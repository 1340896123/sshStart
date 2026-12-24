import { useId, useLayoutEffect, useRef, useState } from "react";

export interface FileActionPrompt {
  title: string;
  path: string;
  message?: string;
  initialName?: string;
  confirmLabel: string;
  onConfirm: (name: string) => void;
}

export function FileActionDialog({ prompt, onClose }: { prompt: FileActionPrompt; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const titleId = useId();
  const [value, setValue] = useState(prompt.initialName ?? "");
  const name = value.trim();
  const invalid = name === "." || name === ".." || /[/\\\0]/.test(name);
  const naming = prompt.initialName !== undefined;

  useLayoutEffect(() => {
    const node = dialog.current;
    node?.showModal();
    input.current?.select();
    return () => node?.close();
  }, []);

  return (
    <dialog className="dialog file-action-dialog" ref={dialog} aria-labelledby={titleId} onCancel={onClose}>
      <form onSubmit={(event) => {
        event.preventDefault();
        if (naming && (!name || invalid)) return;
        onClose();
        prompt.onConfirm(name);
      }}>
        <div className="dialog-header">
          <h2 id={titleId}>{prompt.title}</h2>
        </div>
        <div className="file-action-body">
          <code dir="auto">{prompt.path}</code>
          {prompt.message && <p>{prompt.message}</p>}
          {naming && (
            <label className="field">
              <span>名称</span>
              <input ref={input} value={value} onChange={(event) => setValue(event.target.value)} required />
              {invalid && <span role="alert">请输入单个名称，不能使用 .、.. 或路径分隔符。</span>}
            </label>
          )}
        </div>
        <div className="dialog-footer">
          <button type="button" className="secondary-button" onClick={onClose}>取消</button>
          <button type="submit" className={naming ? "primary-button" : "danger-button"} disabled={naming && (!name || invalid)}>
            {prompt.confirmLabel}
          </button>
        </div>
      </form>
    </dialog>
  );
}
