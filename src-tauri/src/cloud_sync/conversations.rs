use super::*;

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ConversationRequest {
    Version,
    Changes {
        generation: String,
        after: u64,
    },
    Read {
        generation: String,
        id: String,
    },
    Write {
        generation: String,
        id: String,
        expected: Option<u64>,
        // None is an explicit deletion. Never send a plaintext conversation.
        conversation: Option<Value>,
    },
    Finish {
        count: usize,
        uploaded: bool,
    },
}

pub(super) fn checked_session(endpoint: &str, id: &str) -> Result<SyncSession, String> {
    let session = require_session(endpoint)?;
    if session.id != id {
        return Err("同步账号已变更，请重新同步".into());
    }
    Ok(session)
}

fn validate_id(id: &str) -> Result<(), String> {
    if id.is_empty()
        || id == "changes"
        || id.len() > 160
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err("无效的会话 ID".to_string());
    }
    Ok(())
}

fn conversation_request(
    endpoint: String,
    session_id: Option<String>,
    request: ConversationRequest,
) -> Result<Value, String> {
    let mut session = match &request {
        ConversationRequest::Version => require_session(&endpoint)?,
        _ => checked_session(&endpoint, session_id.as_deref().unwrap_or(""))?,
    };
    if let ConversationRequest::Finish { count, uploaded } = &request {
        if let Some(mut record) = sync_state_for_session(&session)?.last_data_sync {
            record.content.conversation_count = *count;
            record.completed_at = unix_timestamp();
            record.direction = if *uploaded { "upload" } else { "download" }.to_string();
            update_data_sync_state(&session, record)?;
        }
        return Ok(Value::Null);
    }
    // Share the HTTP connection pool when importing many conversations.
    static CLIENT: OnceLock<Client> = OnceLock::new();
    if CLIENT.get().is_none() {
        let _ = CLIENT.set(request_client()?);
    }
    let client = CLIENT.get().ok_or("同步连接初始化失败")?;
    let base = format!("{endpoint}/sync/conversations");
    let (url, method, generation, body) = match &request {
        ConversationRequest::Version => (
            format!("{endpoint}/sync/version"),
            reqwest::Method::GET,
            None,
            None,
        ),
        ConversationRequest::Changes { generation, after } => (
            format!("{base}/changes?after={after}"),
            reqwest::Method::GET,
            Some(generation),
            None,
        ),
        ConversationRequest::Read { generation, id } => {
            validate_id(id)?;
            (
                format!("{base}/{id}"),
                reqwest::Method::GET,
                Some(generation),
                None,
            )
        }
        ConversationRequest::Write {
            generation,
            id,
            expected,
            conversation,
        } => {
            validate_id(id)?;
            let mut body = json!({ "expectedUpdatedAt": expected });
            let method = if let Some(item) = conversation {
                if item.get("id").and_then(Value::as_str) != Some(id.as_str()) {
                    return Err("会话 ID 不匹配".into());
                }
                body["ciphertext"] = Value::String(encrypt_cloud_json(item)?);
                reqwest::Method::PUT
            } else {
                reqwest::Method::DELETE
            };
            (format!("{base}/{id}"), method, Some(generation), Some(body))
        }
        ConversationRequest::Finish { .. } => unreachable!(),
    };
    let response = authenticated_request(client, &mut session, |token| {
        let mut builder = client.request(method.clone(), &url).bearer_auth(token);
        if let Some(generation) = generation {
            builder = builder.header("x-sshstar-generation", generation.as_str());
        }
        if let Some(body) = &body {
            builder = builder.json(body);
        }
        builder
    })?;
    checked_session(&endpoint, &session.id)?;
    let status = response.status().as_u16();
    if matches!(request, ConversationRequest::Version) && matches!(status, 404 | 405) {
        return Ok(json!({ "protocol": 1, "sessionId": session.id }));
    }
    if status == 409 || (status == 404 && matches!(request, ConversationRequest::Read { .. })) {
        return Ok(json!({ "conflict": true }));
    }
    if !response.status().is_success() {
        return Err(sync_response_error(response, &session));
    }
    let mut payload = response
        .json::<Value>()
        .map_err(|e| format!("解析会话同步响应失败: {e}"))?;
    match request {
        ConversationRequest::Version => {
            if payload["protocol"] != 2
                || payload["generation"].as_str().is_none_or(str::is_empty)
                || !payload["conversationVersion"].is_u64()
                || !payload
                    .get("dataVersion")
                    .is_some_and(|v| v.is_null() || v.is_u64())
            {
                return Err("无效的同步服务版本响应".into());
            }
            ensure_cloud_key()?;
            let key =
                fs::read(cloud_key_file_path()?).map_err(|e| format!("读取同步密钥失败: {e}"))?;
            // This local cache key never goes to the service.
            payload["scope"] = json!(format!(
                "{}:{}",
                session.id,
                BASE64_STANDARD.encode(digest(&SHA256, &key))
            ));
            payload["sessionId"] = json!(session.id);
            Ok(payload)
        }
        ConversationRequest::Read { id, .. } => {
            if payload.get("ciphertext").is_some_and(Value::is_null) {
                return Ok(json!({ "conflict": true }));
            }
            let ciphertext = payload["ciphertext"]
                .as_str()
                .ok_or("云端会话已变更，请重新同步")?;
            let item = decrypt_cloud_json(ciphertext)?;
            if item.get("id").and_then(Value::as_str) != Some(id.as_str()) {
                return Err("云端会话 ID 校验失败".into());
            }
            Ok(json!({ "conversation": item, "revision": payload["revision"] }))
        }
        _ => Ok(payload),
    }
}

#[tauri::command]
pub async fn sync_conversation(
    endpoint: String,
    session_id: Option<String>,
    request: ConversationRequest,
) -> Result<Value, String> {
    let endpoint = normalize_endpoint(&endpoint)?;
    tauri::async_runtime::spawn_blocking(move || {
        conversation_request(endpoint, session_id, request)
    })
    .await
    .map_err(|e| format!("会话同步失败: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_conversation_ids_can_form_paths() {
        for bad in ["", "../data", "changes", "a?x", "abc/def", "%2e"] {
            assert!(validate_id(bad).is_err());
        }
        assert!(validate_id("ai-conversation-9342_1").is_ok());
    }

    #[test]
    fn deletion_keeps_write_precondition() {
        let request: ConversationRequest = serde_json::from_value(json!({
            "kind":"write", "id":"chat", "expected":19, "generation":"a", "conversation":null
        }))
        .unwrap();
        assert!(matches!(
            request,
            ConversationRequest::Write {
                expected: Some(19),
                conversation: None,
                ..
            }
        ));
    }
}
