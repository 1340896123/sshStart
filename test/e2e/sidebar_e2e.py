"""Exercise the production frontend in a browser without SSH or AI requests."""

import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import time
import unittest
from urllib.request import urlopen

from playwright.sync_api import expect, sync_playwright


ROOT = Path(__file__).resolve().parents[2]
OUTPUT = ROOT / "output" / "sidebar-e2e"


class SidebarTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        OUTPUT.mkdir(parents=True, exist_ok=True)
        cls.playwright = sync_playwright().start()
        cls.addClassCleanup(cls.playwright.stop)
        channel = os.environ.get("SSHSTAR_TEST_BROWSER_CHANNEL", "msedge" if sys.platform == "win32" else "chromium")
        cls.browser = cls.playwright.chromium.launch(channel=channel, headless=True)
        cls.addClassCleanup(cls.browser.close)

    def setUp(self):
        self.context = self.browser.new_context(
            viewport={"width": 1440, "height": 900},
            permissions=["clipboard-read", "clipboard-write"],
            reduced_motion="reduce",
        )
        self.addCleanup(self.context.close)
        self.page = self.context.new_page()
        self.errors = []
        self.page.on("pageerror", lambda error: self.errors.append(str(error)))
        self.page.goto(BASE_URL)
        expect(self.page.get_by_role("heading", name="选择一台服务器开始")).to_be_visible()

    def tearDown(self):
        self.page.screenshot(path=str(OUTPUT / f"{self._testMethodName}.png"))
        self.assertEqual(self.errors, [])

    def button(self, panel):
        return self.page.locator(f'.activity-button[aria-controls="{panel}"]')

    def import_servers(self, entries):
        servers = [{"name": name, "host": f"192.0.2.{index}", "group": group}
                   for index, (name, group) in enumerate(entries, 1)]
        self.page.locator('input[type="file"][accept*="json"]').set_input_files({
            "name": "servers.json", "mimeType": "application/json", "buffer": json.dumps(servers).encode(),
        })
        expect(self.page.locator(".server-tree-row")).to_have_count(len(entries))

    def drag_tree_item(self, source, target, ratio=0.5, *, release=True):
        start, end = source.bounding_box(), target.bounding_box()
        self.page.mouse.move(start["x"] + start["width"] / 2, start["y"] + start["height"] / 2)
        self.page.mouse.down()
        self.page.mouse.move(end["x"] + end["width"] / 2, end["y"] + end["height"] * ratio, steps=8)
        if release:
            self.page.mouse.up()

    def test_server_tree_pointer_sort_and_move(self):
        self.import_servers([("A", "G1"), ("B", "G1"), ("C", "G2")])
        tree = self.page.get_by_role("tree")
        tree.evaluate("el => el.addEventListener('dragstart', () => el.dataset.nativeDrag = 'yes')")
        names = tree.locator(".server-copy strong")
        a, b, c = [tree.locator(".server-tree-row").filter(has=self.page.get_by_text(name, exact=True)) for name in "ABC"]
        self.drag_tree_item(a, b, 0.9, release=False)
        self.assertIsNone(tree.get_attribute("data-native-drag"))
        expect(tree.locator(".drop-after")).to_contain_text("B")
        self.page.mouse.up()
        expect(names).to_have_text(["B", "A", "C"])
        expect(tree.locator('[aria-selected="true"]')).to_contain_text("C")
        self.drag_tree_item(c, b, 0.1)
        expect(names).to_have_text(["C", "B", "A"])
        g2 = tree.get_by_text("G2", exact=True)
        g2.click()
        self.drag_tree_item(b, g2)
        expect(names).to_have_text(["C", "A", "B"])
        with self.page.expect_download() as export:
            self.page.get_by_title("导出全部服务器").click()
        saved = json.loads(export.value.path().read_text(encoding="utf-8"))
        self.assertEqual([(s["name"], s["group"]) for s in saved["servers"]],
                         [("C", "G1"), ("A", "G1"), ("B", "G2")])
        expect(self.page.get_by_role("tab")).to_have_count(0)

    def test_server_tree_group_order_nesting_and_cancel(self):
        self.import_servers([("A", "G1"), ("B", "G2"), ("C", "G3")])
        tree = self.page.get_by_role("tree")
        groups = tree.locator(".tree-label")
        g1, g2, g3 = [tree.locator(".server-tree-group-row").filter(has_text=name) for name in ("G1", "G2", "G3")]
        self.drag_tree_item(g3, g1, 0.05)
        expect(groups).to_have_text(["G3", "G1", "G2"])
        self.drag_tree_item(g1, g2)
        expect(tree.locator('.server-tree-group-row[aria-level="2"]')).to_contain_text("G1")
        self.drag_tree_item(g2, g1)
        expect(groups).to_have_text(["G3", "G2", "G1"])
        self.drag_tree_item(g3, g2, release=False)
        expect(tree.locator(".drop-inside")).to_contain_text("G2")
        self.page.keyboard.press("Escape")
        self.page.mouse.up()
        expect(tree.locator(".dragging, .drop-inside, .tree-root-drop-zone")).to_have_count(0)
        expect(groups).to_have_text(["G3", "G2", "G1"])
        expect(tree.locator(".server-tree-row")).to_have_count(3)

    def test_server_tree_click_search_and_drop_outside(self):
        self.import_servers([("A", "G"), ("B", "G")])
        tree = self.page.get_by_role("tree")
        rows = tree.locator(".server-tree-row")
        names = rows.locator("strong")
        rows.first.click()
        expect(rows.first).to_have_attribute("aria-selected", "true")
        self.page.get_by_role("button", name="A 操作", exact=True).click()
        expect(self.page.locator(".tree-context-menu")).to_be_visible()
        self.page.keyboard.press("Escape")
        search = self.page.get_by_label("搜索服务器或分组")
        search.fill("G")
        self.drag_tree_item(rows.first, rows.last, 0.9, release=False)
        expect(tree.locator(".dragging")).to_have_count(0)
        self.page.mouse.up()
        search.clear()
        self.drag_tree_item(rows.first, rows.last, 0.9, release=False)
        expect(tree.locator(".dragging")).to_have_count(1)
        self.page.get_by_role("heading", name="选择一台服务器开始").hover()
        self.page.mouse.up()
        expect(names).to_have_text(["A", "B"])
        expect(tree.locator(".dragging, .drop-after")).to_have_count(0)
        rows.last.dblclick()
        expect(self.page.get_by_role("tab")).to_have_attribute("title", "B")

    def test_server_tree_drag_handle_scroll_and_ungroup(self):
        self.import_servers([(f"S{i}", "Group") for i in range(24)])
        tree = self.page.get_by_role("tree")
        handle = tree.locator(".server-tree-row .tree-drag-handle").first
        box = tree.bounding_box()
        handle.hover()
        self.page.mouse.down()
        self.page.mouse.move(box["x"] + 80, box["y"] + box["height"] - 18, steps=4)
        zone = tree.locator(".tree-root-drop-zone")
        expect(zone).to_be_in_viewport(ratio=0.95, timeout=10000)
        expect(zone).to_have_class("tree-root-drop-zone drop-target")
        self.page.mouse.up()
        expect(tree.locator(".tree-label")).to_have_text(["Group", "未分组"])
        expect(tree.locator(".server-copy strong").last).to_have_text("S0")

    def drag_ai_pane_to_width(self, width):
        separator = self.page.get_by_role("separator", name="调整 AI 助手宽度")
        x, y, current_width = separator.evaluate("""splitter => {
            const box = splitter.getBoundingClientRect();
            return [box.x + box.width / 2, box.y + box.height / 2, splitter.nextElementSibling.getBoundingClientRect().width];
        }""")
        self.page.mouse.move(x, y)
        self.page.mouse.down()
        self.page.mouse.move(x + current_width - width, y, steps=8)
        self.page.mouse.up()

    def check_navigation(self):
        buttons = self.page.locator(".activity-button[aria-controls]")
        for button in buttons.all():
            expanded = button.get_attribute("aria-expanded") == "true"
            self.assertEqual("active" in button.get_attribute("class").split(), expanded)
            target = self.page.locator(f'#{button.get_attribute("aria-controls")}')
            self.assertEqual(target.is_visible(), expanded)

    def open_session(self):
        self.page.get_by_role("button", name="添加第一台服务器").click()
        self.page.get_by_label("显示名称", exact=True).fill("Sidebar preview")
        self.page.get_by_label("主机地址", exact=True).fill("127.0.0.1")
        self.page.get_by_role("button", name="保存并连接").click()
        expect(self.page.locator(".workspace-session.active .terminal-status")).to_contain_text("已连接")

    def mock_ai(self):
        self.page.evaluate("""() => {
            window.aiCalls = [];
            window.aiCallbacks = {};
            window.aiListeners = {};
            window.aiSequence = 0;
            window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
            window.__TAURI_INTERNALS__ = {
                metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
                transformCallback(callback) {
                    const id = ++window.aiSequence;
                    window.aiCallbacks[id] = callback;
                    return id;
                },
                async invoke(command, args) {
                    window.aiCalls.push({ command, args });
                    if (command === 'plugin:event|listen') { window.aiListeners[args.event] = args.handler; return 1; }
                    if (command === 'sync_list_key_files') return [];
                    if (command === 'list_rig_models') return Array.from({ length: 40 }, (_, i) => 'review-model-' + i);
                    if (command === 'upload_ai_attachment') {
                        if (window.aiDeferUpload) return new Promise(resolve => { window.finishUpload = resolve; });
                        return { remotePath: '/tmp/review.png', size: 8 };
                    }
                    if (command === 'run_ai_agent') {
                        window.aiRun = args;
                        return new Promise((resolve, reject) => { window.finishAi = resolve; window.failAi = reject; });
                    }
                    if (command === 'resolve_ai_approval' && window.aiDeferApproval) return new Promise(resolve => { window.finishApproval = resolve; });
                    if (command === 'cancel_ai_run') {
                        if (window.aiDeferCancel) return new Promise(resolve => {
                            window.finishCancel = () => { window.failAi('AI 运行已取消'); resolve(null); };
                        });
                        window.failAi('AI 运行已取消');
                    }
                    return null;
                }
            };
            window.emitAi = event => {
                const runId = window.aiRun.runId;
                const callback = window.aiCallbacks[window.aiListeners['ai-agent:' + runId]];
                callback({ event: 'ai-agent:' + runId, id: 1, payload: {
                    runId, sequence: ++window.aiSequence, timestamp: Date.now(), ...event
                }});
            };
        }""")

    def send_ai(self, pane, text):
        self.page.evaluate("window.aiRun = null")
        pane.get_by_role("textbox", name="给 AI 助手发送消息").fill(text)
        pane.get_by_role("button", name="发送", exact=True).click()
        self.page.wait_for_function("!!window.aiRun")

    def finish_ai(self, pane):
        self.page.evaluate("window.finishAi({ content: '检查完成' })")
        expect(pane.get_by_role("button", name="停止助手")).to_have_count(0)

    def open_model_picker(self, pane):
        picker = pane.get_by_role("dialog", name="选择对话模型")
        if not picker.is_visible():
            pane.get_by_role("button", name="选择模型：").click()
        return picker

    def settings_provider(self, name):
        return self.page.get_by_role("treeitem", name=name, exact=True).locator(":scope > .provider-tree-row")

    def settings_model(self, provider, model):
        return self.page.get_by_role("treeitem", name=provider, exact=True).get_by_role("treeitem", name=model, exact=True)

    def test_left_panels_toggle_and_restore(self):
        self.check_navigation()
        for panel in ["server-sidebar", "snippet-sidebar", "transfer-sidebar"]:
            button = self.button(panel)
            if button.get_attribute("aria-expanded") != "true":
                button.click()
            self.check_navigation()
            button.click()
            expect(self.page.locator("aside.server-sidebar")).to_have_count(0)
            self.check_navigation()
            button.focus()
            button.press("Space")
            self.check_navigation()
            expect(button).to_have_attribute("aria-expanded", "true")
        self.page.get_by_role("button", name="收起侧边栏", exact=True).click()
        self.check_navigation()
        self.page.get_by_role("button", name="展开侧边栏", exact=True).click()
        expect(self.page.locator("#transfer-sidebar")).to_be_visible()
        self.check_navigation()

    def test_snippets_search_copy_and_revisit(self):
        self.button("snippet-sidebar").click()
        search = self.page.get_by_role("textbox", name="搜索命令片段")
        search.fill("df")
        expect(self.page.locator(".snippet-card")).to_have_count(1)
        self.page.get_by_role("button", name="复制磁盘空间").click()
        expect(self.page.locator(".snippet-copy-status")).to_have_text("命令已复制")
        self.assertEqual(self.page.evaluate("navigator.clipboard.readText()"), "df -hT")
        self.button("transfer-sidebar").click()
        self.button("snippet-sidebar").click()
        expect(search).to_have_value("df")
        search.fill("no-such-command")
        expect(self.page.get_by_text("没有匹配的命令片段", exact=True)).to_be_visible()
        search.fill("")
        expect(self.page.locator(".snippet-card")).to_have_count(6)
        self.check_navigation()

    def test_ai_without_session_has_visible_feedback(self):
        ai = self.page.get_by_role("button", name="AI 助手", exact=True)
        ai.click()
        self.check_navigation()
        ai.click()
        expect(self.page.get_by_role("heading", name="连接服务器后开始对话")).to_be_visible()
        self.button("snippet-sidebar").click()
        self.page.get_by_role("button", name="选择服务器", exact=True).click()
        expect(self.page.locator("#server-sidebar")).to_be_visible()
        self.check_navigation()
        self.page.get_by_role("button", name="关闭助手", exact=True).click()
        self.check_navigation()

    def test_ai_drafts_and_terminals_survive_switching(self):
        self.open_session()
        ai = self.page.get_by_role("button", name="AI 助手", exact=True)
        pane = self.page.locator(".workspace-session.active .ai-pane")
        draft = pane.get_by_role("textbox")
        draft.fill("draft one\nkeep this text")
        pane.evaluate("element => element.dataset.retained = 'yes'")
        terminal = self.page.locator(".workspace-session.active .xterm")
        terminal.evaluate("element => element.dataset.retained = 'yes'")
        ai.click()
        expect(pane).to_be_hidden()
        self.check_navigation()
        self.page.get_by_role("button", name="打开 AI 助手", exact=True).click()
        expect(draft).to_have_value("draft one\nkeep this text")
        expect(pane).to_have_attribute("data-retained", "yes")
        self.button("snippet-sidebar").click()
        self.button("transfer-sidebar").click()
        self.button("server-sidebar").click()
        expect(terminal).to_have_attribute("data-retained", "yes")
        self.page.get_by_role("button", name="为当前服务器新建会话").click()
        expect(self.page.locator(".session-tab")).to_have_count(2)
        second_draft = self.page.locator(".workspace-session.active .ai-pane textarea")
        expect(second_draft).to_have_value("")
        second_draft.fill("draft two")
        self.page.locator(".session-tab").first.click()
        expect(draft).to_have_value("draft one\nkeep this text")
        pane.get_by_role("button", name="关闭助手", exact=True).click()
        ai.click()
        expect(draft).to_have_value("draft one\nkeep this text")
        self.check_navigation()

    def test_agent_context_compression_settings(self):
        def open_agent_settings():
            self.page.get_by_title("设置", exact=True).click()
            self.page.get_by_role("button", name="Agent", exact=True).click()

        open_agent_settings()
        enabled = self.page.get_by_role("checkbox", name="自动压缩上下文")
        threshold = self.page.get_by_role("spinbutton", name="自动压缩阈值")
        slider = self.page.get_by_role("slider", name="调整自动压缩阈值")
        expect(enabled).to_be_checked()
        expect(threshold).to_have_value("80")
        self.page.get_by_role("spinbutton", name="最大上下文").fill("128000")
        threshold.fill("70")
        expect(slider).to_have_value("70")
        expect(self.page.get_by_text("预计达到 89,600 Token 时触发")).to_be_visible()
        slider.press("ArrowRight")
        expect(threshold).to_have_value("71")
        self.page.get_by_role("button", name="保存设置", exact=True).click()
        self.page.get_by_role("button", name="关闭设置", exact=True).click()
        open_agent_settings()
        expect(threshold).to_have_value("71")
        enabled.press("Space")
        expect(threshold).to_have_count(0)
        self.page.get_by_role("button", name="保存设置", exact=True).click()
        self.page.get_by_role("button", name="关闭设置", exact=True).click()
        open_agent_settings()
        expect(enabled).not_to_be_checked()
        enabled.press("Space")
        expect(threshold).to_have_value("71")

    def test_ai_provider_tree_links_selection_and_supports_keyboard(self):
        self.open_session()
        self.page.get_by_role("button", name="助手设置", exact=True).click()
        tree = self.page.get_by_role("tree", name="模型提供商列表")
        editor = self.page.locator(".provider-editor")
        first = tree.get_by_role("treeitem", name="默认提供商", exact=True)
        expect(first).to_have_attribute("aria-selected", "true")
        expect(editor).to_have_attribute("aria-label", "提供商配置")
        self.page.get_by_label("API Key", exact=True).fill("tree-primary-key")
        self.settings_model("默认提供商", "gpt-4.1-mini").click()
        expect(editor).to_have_attribute("aria-label", "模型配置")
        expect(self.page.get_by_label("API Key", exact=True)).to_have_count(0)
        self.page.get_by_label("模型 ID", exact=True).fill("primary/model")
        self.page.get_by_label("默认思考强度", exact=True).select_option("high")
        child = self.settings_model("默认提供商", "primary/model")
        expect(child).to_have_attribute("aria-selected", "true")
        child.focus()
        child.press("ArrowLeft")
        expect(first).to_be_focused()
        expect(self.page.get_by_label("API Key", exact=True)).to_have_value("tree-primary-key")
        first.press("ArrowLeft")
        expect(first).to_have_attribute("aria-expanded", "false")
        expect(child).to_have_count(0)
        first.press("ArrowRight")
        expect(first).to_have_attribute("aria-expanded", "true")
        first.press("ArrowRight")
        expect(child).to_be_focused()
        expect(self.page.get_by_label("默认思考强度", exact=True)).to_have_value("high")
        self.page.get_by_role("button", name="添加提供商", exact=True).click()
        expect(editor).to_have_attribute("aria-label", "提供商配置")
        self.page.get_by_label("提供商名称").fill("Other")
        self.page.get_by_label("Base URL").fill("https://other.example/v1")
        self.page.get_by_label("API Key", exact=True).fill("tree-other-key")
        self.settings_model("Other", "未命名模型").click()
        self.page.get_by_label("模型 ID", exact=True).fill("other/model")
        self.page.get_by_label("默认思考强度", exact=True).select_option("medium")
        self.page.get_by_role("button", name="添加模型", exact=True).click()
        expect(self.page.get_by_label("模型 ID", exact=True)).to_have_value("")
        self.page.get_by_label("模型 ID", exact=True).fill("other/temporary")
        self.page.get_by_role("button", name="删除模型 other/temporary", exact=True).click()
        expect(self.page.get_by_label("模型 ID", exact=True)).to_have_value("other/model")
        expect(self.page.get_by_label("默认思考强度", exact=True)).to_have_value("medium")
        self.page.get_by_role("button", name="设为当前模型", exact=True).click()
        for width, height in [(1440, 900), (960, 620)]:
            self.page.set_viewport_size({"width": width, "height": height})
            left = self.page.locator(".provider-tree-panel").bounding_box()
            right = editor.bounding_box()
            self.assertLessEqual(left["x"] + left["width"], right["x"])
            for box in [left, right]:
                self.assertGreaterEqual(box["x"], 0)
                self.assertLessEqual(box["x"] + box["width"], width)
                self.assertLessEqual(box["y"] + box["height"], height)
            self.assertTrue(editor.evaluate("e => e.scrollWidth <= e.clientWidth + 1"))
            self.page.screenshot(path=str(OUTPUT / f"ai-provider-tree-{width}.png"))
        other = self.settings_model("Other", "other/model")
        other.focus()
        other.press("Home")
        expect(first).to_be_focused()
        expect(self.page.get_by_label("API Key", exact=True)).to_have_value("tree-primary-key")
        first.press("End")
        expect(other).to_be_focused()
        expect(self.page.get_by_label("模型 ID", exact=True)).to_have_value("other/model")
        expect(tree.locator('[aria-selected="true"]')).to_have_count(1)
        self.page.get_by_role("button", name="保存设置", exact=True).click()
        self.page.get_by_role("button", name="关闭设置", exact=True).click()
        pane = self.page.locator(".workspace-session.active .ai-pane")
        self.open_model_picker(pane)
        expect(pane.get_by_label("思考强度", exact=True)).to_have_value("medium")

    def test_ai_provider_settings_and_switching(self):
        self.open_session()
        self.mock_ai()
        self.page.get_by_role("button", name="助手设置", exact=True).click()
        self.page.get_by_label("提供商名称").fill("Primary")
        self.page.get_by_label("API Key", exact=True).fill("primary-key")
        self.settings_model("Primary", "gpt-4.1-mini").click()
        self.page.get_by_label("模型 ID", exact=True).fill("fast-model")
        first_model = self.page.locator(".provider-model-card").first
        for label in ["自动", "极低", "中", "高", "超高"]:
            first_model.get_by_role("checkbox", name=label, exact=True).uncheck()
        first_model.get_by_label("默认思考强度", exact=True).select_option("low")
        self.page.get_by_role("button", name="添加模型", exact=True).click()
        self.page.get_by_label("模型 ID", exact=True).fill("shared-model")
        self.page.get_by_label("默认思考强度", exact=True).select_option("high")
        self.page.get_by_role("button", name="添加提供商", exact=True).click()
        self.page.get_by_label("提供商名称").fill("Secondary")
        self.page.get_by_label("Base URL").fill("https://secondary.example/v1")
        self.page.get_by_label("接口模式").select_option("responses")
        self.page.get_by_label("API Key", exact=True).fill("secondary-key")
        self.settings_model("Secondary", "未命名模型").click()
        self.page.get_by_label("模型 ID", exact=True).fill("shared-model")
        self.page.get_by_label("默认思考强度", exact=True).select_option("medium")
        self.settings_provider("Secondary").click()
        self.page.get_by_role("button", name="获取模型", exact=True).click()
        self.page.get_by_label("搜索提供商模型").fill("review-model-1")
        self.page.get_by_role("button", name="review-model-1", exact=True).click()
        expect(self.page.get_by_role("treeitem", name="Secondary", exact=True).get_by_role("treeitem")).to_have_count(2)
        self.page.screenshot(path=str(OUTPUT / "ai-provider-settings.png"))
        for width in [960, 1440]:
            self.page.set_viewport_size({"width": width, "height": 900})
            self.assertTrue(self.page.locator(".provider-settings").evaluate("e => e.scrollWidth <= e.clientWidth + 1"))
        self.page.get_by_role("button", name="保存设置", exact=True).click()
        expect(self.page.get_by_role("button", name="已保存", exact=True)).to_be_visible()
        self.page.get_by_role("button", name="关闭设置", exact=True).click()
        pane = self.page.locator(".workspace-session.active .ai-pane")
        provider = pane.get_by_label("模型提供商", exact=True)
        effort = pane.get_by_label("思考强度", exact=True)
        model = pane.get_by_role("button", name="选择模型：")
        self.open_model_picker(pane)
        expect(effort).to_have_value("low")
        self.assertEqual(effort.locator("option").evaluate_all("items => items.map(i => i.value)"), ["none", "low"])
        pane.get_by_role("button", name="shared-model", exact=True).click()
        expect(effort).to_have_value("high")
        effort.select_option("xhigh")
        provider.select_option(label="Secondary")
        expect(effort).to_have_value("medium")
        effort.select_option("high")
        provider.select_option(label="Primary")
        expect(effort).to_have_value("xhigh")
        provider.select_option(label="Secondary")
        expect(effort).to_have_value("high")
        self.page.screenshot(path=str(OUTPUT / "ai-provider-switcher.png"))
        self.send_ai(pane, "检查提供商切换")
        request = self.page.evaluate("window.aiRun")
        self.assertEqual(request["config"]["endpoint"], "https://secondary.example/v1")
        self.assertEqual(request["config"]["apiKey"], "secondary-key")
        self.assertEqual(request["config"]["apiMode"], "responses")
        self.assertEqual(request["config"]["model"], "shared-model")
        self.assertEqual(request["config"]["reasoningEffort"], "high")
        self.open_model_picker(pane)
        expect(provider).to_be_enabled()
        pane.get_by_role("button", name="完成", exact=True).click()
        self.finish_ai(pane)
        stored = self.page.evaluate("window.aiCalls.filter(c => c.command === 'save_app_changes' && c.args.changes.aiConfig).at(-1).args.changes.aiConfig")
        self.assertEqual(stored["model"], "fast-model")
        self.assertEqual(stored["reasoningEffort"], "low")
        self.assertEqual(stored["selectedProviderId"], stored["providers"][0]["id"])
        self.assertNotIn("apiKey", stored)
        self.assertTrue(all("apiKey" not in p for p in stored["providers"]))
        saved_chat = self.page.evaluate("window.aiCalls.filter(c => c.command === 'save_app_changes' && c.args.changes.aiConversations).at(-1).args.changes.aiConversations[0]")
        self.assertNotIn("secondary-key", str(saved_chat))
        self.assertNotIn("primary-key", str(saved_chat))
        pane.get_by_role("button", name="新建会话", exact=True).click()
        expect(model).to_have_attribute("aria-label", "选择模型：fast-model")
        self.open_model_picker(pane)
        expect(effort).to_have_value("low")
        expect(provider.locator("option:checked")).to_have_text("Primary")
        pane.get_by_role("button", name="完成", exact=True).click()
        pane.get_by_role("button", name="历史会话", exact=True).click()
        pane.locator(".ai-history-select").filter(has_text="检查提供商切换").click()
        self.open_model_picker(pane)
        expect(provider.locator("option:checked")).to_have_text("Secondary")
        expect(effort).to_have_value("high")
        pane.get_by_role("button", name="完成", exact=True).click()
        key_calls = self.page.evaluate("window.aiCalls.filter(c => c.command === 'store_ai_key').map(c => c.args)")
        self.assertEqual({c["apiKey"] for c in key_calls}, {"primary-key", "secondary-key"})
        self.page.get_by_role("button", name="助手设置", exact=True).click()
        expect(self.page.get_by_label("提供商名称")).to_have_value("Primary")
        self.settings_provider("Secondary").click()
        self.page.get_by_role("button", name="移除已保存密钥", exact=True).click()
        expect(self.page.get_by_label("API Key", exact=True)).to_have_value("")
        self.page.get_by_role("button", name="删除提供商", exact=True).click()
        expect(self.page.locator(".provider-tree-branch")).to_have_count(1)
        self.page.get_by_role("button", name="保存设置", exact=True).click()
        self.page.get_by_role("button", name="关闭设置", exact=True).click()
        self.open_model_picker(pane)
        expect(provider.locator("option")).to_have_count(1)
        expect(effort).to_have_value("xhigh")

    def test_ai_model_and_effort_are_sent_without_changing_defaults(self):
        self.open_session()
        self.page.get_by_role("button", name="助手设置", exact=True).click()
        self.settings_model("默认提供商", "gpt-4.1-mini").click()
        self.page.get_by_label("模型 ID", exact=True).fill("test-fast")
        self.page.get_by_role("button", name="添加模型", exact=True).click()
        self.page.get_by_label("模型 ID", exact=True).fill("test-reasoning")
        self.page.get_by_role("button", name="保存设置", exact=True).click()
        self.page.get_by_role("button", name="关闭设置", exact=True).click()
        # Mock desktop IPC only; exercise the production React UI and agent hook.
        self.page.evaluate("""() => {
            window.aiCalls = [];
            window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
            window.__TAURI_INTERNALS__ = {
                metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
                transformCallback() { return 1; },
                async invoke(command, args) {
                    window.aiCalls.push({ command, args });
                    if (command === 'list_rig_models') return ['test-fast', 'test-reasoning', 'test-fast'];
                    if (command === 'plugin:event|listen') return 1;
                    if (command === 'run_ai_agent') return new Promise(resolve => { window.finishAi = resolve; });
                    return null;
                }
            };
        }""")
        pane = self.page.locator(".workspace-session.active .ai-pane")
        expect(pane.get_by_role("button", name="允许使用工具", exact=True)).to_have_count(0)
        permissions = pane.get_by_label("助手权限", exact=True)
        expect(permissions).to_have_value("request")
        model = pane.get_by_role("button", name="选择模型：")
        model.click()
        picker = pane.get_by_role("dialog", name="选择对话模型")
        expect(picker.get_by_role("button", name="test-fast", exact=True)).to_have_count(1)
        picker.get_by_role("button", name="test-reasoning", exact=True).click()
        expect(model).to_have_attribute("aria-label", "选择模型：test-reasoning")
        pane.get_by_label("思考强度", exact=True).select_option("xhigh")
        expect(pane.get_by_label("思考强度", exact=True)).to_have_value("xhigh")
        draft = pane.get_by_role("textbox", name="给 AI 助手发送消息")
        draft.fill("检查服务状态")
        draft.press("Shift+Enter")
        expect(draft).to_have_value("检查服务状态\n")
        draft.press("Enter")
        expect(pane.get_by_role("button", name="停止助手")).to_be_visible()
        expect(model).to_be_enabled()
        self.open_model_picker(pane)
        expect(pane.get_by_label("思考强度", exact=True)).to_be_enabled()
        pane.get_by_role("button", name="完成", exact=True).click()
        expect(permissions).to_be_disabled()
        request = self.page.evaluate("window.aiCalls.find(c => c.command === 'run_ai_agent').args")
        self.assertTrue(request["allowTools"])
        self.assertEqual(request["approvalPolicy"], "request")
        self.assertEqual(request["config"]["model"], "test-reasoning")
        self.assertEqual(request["config"]["reasoningEffort"], "xhigh")
        self.assertEqual(request["messages"][-1]["content"], "检查服务状态")
        self.page.evaluate("""window.finishAi({
            content: '服务运行正常。\\n\\n- CPU 使用率：12%\\n- 内存使用率：38%\\n\\n可以继续查看日志，或检查最近一次部署。',
            usage: { available: true, inputTokens: 500, outputTokens: 80, totalTokens: 580, cachedTokens: 100, reasoningTokens: 20, contextTokens: 500, requests: 1 }
        })""")
        expect(pane.locator(".markdown-body")).to_contain_text("服务运行正常")
        expect(model).to_be_enabled()
        pane.screenshot(path=str(OUTPUT / "ai-chat.png"))
        model.click()
        pane.get_by_role("textbox", name="搜索模型 ID").fill("test-fast")
        pane.get_by_role("button", name="test-fast", exact=True).click()
        expect(pane.get_by_label("思考强度", exact=True)).to_have_value("auto")
        pane.get_by_role("button", name="完成", exact=True).click()
        for policy in ["request", "full-access"]:
            permissions.select_option(policy)
            draft.fill("继续检查")
            draft.press("Enter")
            self.page.wait_for_function("count => window.aiCalls.filter(c => c.command === 'run_ai_agent').length === count", arg=2 if policy == "request" else 3)
            request = self.page.evaluate("window.aiCalls.filter(c => c.command === 'run_ai_agent').at(-1).args")
            self.assertTrue(request["allowTools"])
            self.assertEqual(request["approvalPolicy"], policy)
            self.assertEqual(request["config"]["model"], "test-fast")
            self.assertEqual(request["config"]["reasoningEffort"], "auto")
            expect(permissions).to_be_disabled()
            self.page.evaluate("window.finishAi({ content: '检查完成', usage: { available: false } })")
            expect(pane.get_by_role("button", name="发送", exact=True)).to_be_visible()
        self.assertFalse(self.page.evaluate("window.aiCalls.some(c => c.command === 'save_app_changes' && c.args.changes.aiConfig)"))

    def test_ai_model_is_isolated_between_tabs_and_conversations(self):
        self.open_session()
        self.page.get_by_role("button", name="助手设置", exact=True).click()
        self.page.get_by_role("button", name="添加模型", exact=True).click()
        self.page.get_by_label("模型 ID", exact=True).fill("other-model")
        self.page.get_by_role("button", name="保存设置", exact=True).click()
        self.page.get_by_role("button", name="关闭设置", exact=True).click()
        self.page.get_by_role("button", name="为当前服务器新建会话").click()
        self.mock_ai()
        pane = self.page.locator(".workspace-session.active .ai-pane")
        model = pane.get_by_role("button", name="选择模型：")
        self.send_ai(pane, "第一轮")
        self.finish_ai(pane)
        self.open_model_picker(pane).get_by_role("button", name="other-model", exact=True).click()
        pane.get_by_label("思考强度", exact=True).select_option("high")
        pane.get_by_role("button", name="完成", exact=True).click()
        tabs = self.page.get_by_role("tab")
        tabs.first.click()
        expect(model).to_have_attribute("aria-label", "选择模型：gpt-4.1-mini")
        tabs.last.click()
        expect(model).to_have_attribute("aria-label", "选择模型：other-model")
        pane.get_by_role("button", name="新建会话", exact=True).click()
        self.send_ai(pane, "第二轮")
        self.assertEqual(self.page.evaluate("window.aiRun.config.model"), "gpt-4.1-mini")
        self.finish_ai(pane)
        pane.get_by_role("button", name="历史会话", exact=True).click()
        pane.locator(".ai-history-select").filter(has_text="第一轮").click()
        self.send_ai(pane, "继续第一轮")
        self.assertEqual(self.page.evaluate("window.aiRun.config.model"), "other-model")
        self.assertEqual(self.page.evaluate("window.aiRun.config.reasoningEffort"), "high")
        self.finish_ai(pane)

    def test_ai_statistics_click_details_and_dismiss(self):
        self.open_session()
        self.mock_ai()
        pane = self.page.locator(".workspace-session.active .ai-pane")
        stats = pane.get_by_role("button", name="会话统计", exact=True)
        stats.hover()
        expect(pane.get_by_role("dialog", name="会话统计", exact=True)).to_have_count(0)
        stats.click()
        details = pane.get_by_role("dialog", name="会话统计", exact=True)
        expect(details).to_be_visible()
        expect(details.locator("dd").nth(2)).to_have_text("--")
        stats.click()
        expect(details).to_have_count(0)
        self.send_ai(pane, "验证会话统计")
        self.page.evaluate("""() => {
            const start = Date.now() - 12000;
            window.emitAi({ type: 'run_started', timestamp: start });
            window.emitAi({ type: 'reasoning_delta', delta: '分析任务', timestamp: start + 1000 });
            window.emitAi({ type: 'tool_started', actionId: 'stats-tool', tool: 'exec_command', command: 'uptime', arguments: {}, startedAt: start + 3000, timestamp: start + 3000 });
            window.emitAi({ type: 'tool_finished', actionId: 'stats-tool', tool: 'exec_command', command: 'uptime', output: 'ok', exitCode: 0, status: 'completed', startedAt: start + 3000, completedAt: start + 8000, timestamp: start + 8000 });
            window.emitAi({ type: 'text_delta', delta: '检查完成', timestamp: start + 10000 });
            window.finishAi({ content: '检查完成', usage: { available: true, inputTokens: 1000, outputTokens: 400, totalTokens: 1400, cachedTokens: 250, reasoningTokens: 100, contextTokens: 250000, contextBreakdown: { systemPromptTokens: 1500, toolDefinitionTokens: 17300, conversationTokens: 231200 }, requests: 2 } });
        }""")
        expect(pane.get_by_role("button", name="停止助手", exact=True)).to_have_count(0)
        expect(stats).to_contain_text("1 轮 1 步")
        stats.focus()
        stats.press("Enter")
        expect(details).to_be_visible()
        expect(details.locator("dd").nth(1)).to_have_text("5.0秒")
        expect(details.locator("dd").nth(2)).to_have_text("1.0秒")
        expect(details.locator("dd").nth(3)).to_have_text("100 tok/s")
        self.page.get_by_role("separator", name="调整 AI 助手宽度").press("End")
        stats.click()
        expect(details).to_be_visible()
        pane.screenshot(path=str(OUTPUT / "ai-session-statistics.png"))
        self.page.keyboard.press("Escape")
        expect(details).to_have_count(0)
        expect(stats).to_be_focused()
        token = pane.get_by_role("button", name="当前会话 Token 用量", exact=True)
        token.click()
        tokens = pane.get_by_role("dialog", name="Token 用量", exact=True)
        expect(tokens).to_be_visible()
        expect(tokens.locator(".token-usage-heading")).to_contain_text("1,400 tok")
        expect(tokens).to_contain_text("750 tok")
        expect(tokens).to_contain_text("25%")
        pane.screenshot(path=str(OUTPUT / "ai-token-usage.png"))
        pane.get_by_role("button", name="上下文用量", exact=True).click()
        context = pane.get_by_role("dialog", name="上下文用量", exact=True)
        expect(tokens).to_have_count(0)
        expect(context).to_contain_text("~250K / 1M")
        expect(context).to_contain_text("25%")
        expect(context).to_contain_text("~1.5K")
        expect(context.get_by_role("progressbar", name="上下文占用")).to_have_attribute("aria-valuenow", "250000")
        pane.screenshot(path=str(OUTPUT / "ai-context-usage.png"))
        pane.get_by_role("textbox", name="给 AI 助手发送消息").click(position={"x": 10, "y": 10})
        expect(context).to_have_count(0)
        self.page.set_viewport_size({"width": 960, "height": 620})
        self.drag_ai_pane_to_width(300)
        expect(pane).to_have_css("width", "300px")
        for name in ["会话统计", "当前会话 Token 用量", "上下文用量"]:
            trigger = pane.get_by_role("button", name=name, exact=True)
            trigger.click()
            box = pane.locator(".token-usage-popover").bounding_box()
            bounds = pane.bounding_box()
            self.assertGreaterEqual(box["x"], bounds["x"])
            self.assertLessEqual(box["x"] + box["width"], bounds["x"] + bounds["width"])
            self.assertGreaterEqual(box["y"], 0)
        pane.get_by_role("button", name="新建会话", exact=True).click()
        expect(pane.locator(".token-usage-popover")).to_have_count(0)
        expect(stats).to_contain_text("0 轮 0 步")

    def test_ai_configured_model_search_and_keyboard_dismiss(self):
        self.open_session()
        self.page.get_by_role("button", name="助手设置", exact=True).click()
        self.settings_model("默认提供商", "gpt-4.1-mini").click()
        self.page.get_by_label("模型 ID", exact=True).fill("private/custom-reasoning-model")
        self.page.get_by_role("button", name="保存设置", exact=True).click()
        self.page.get_by_role("button", name="关闭设置", exact=True).click()
        pane = self.page.locator(".workspace-session.active .ai-pane")
        model = pane.get_by_role("button", name="选择模型：")
        model.click()
        search = pane.get_by_role("textbox", name="搜索模型 ID")
        expect(search).to_be_focused()
        expect(pane.locator(".composer-model-note")).to_contain_text("1 个已配置模型")
        search.fill("private/custom-reasoning-model")
        search.press("Enter")
        expect(model).to_have_attribute("aria-label", "选择模型：private/custom-reasoning-model")
        effort = pane.get_by_label("思考强度", exact=True)
        for value in ["none", "minimal", "low", "medium", "high", "xhigh", "auto"]:
            effort.select_option(value)
            expect(effort).to_have_value(value)
        search.press("Escape")
        expect(pane.get_by_role("dialog", name="选择对话模型")).to_have_count(0)
        expect(model).to_be_focused()
        model.click()
        pane.get_by_role("textbox", name="给 AI 助手发送消息").click()
        expect(pane.get_by_role("dialog", name="选择对话模型")).to_have_count(0)
        pane.get_by_role("button", name="助手设置", exact=True).click()
        self.settings_model("默认提供商", "private/custom-reasoning-model").click()
        expect(self.page.get_by_label("模型 ID", exact=True).first).to_have_value("private/custom-reasoning-model")

    def test_ai_composer_controls_fit_narrow_pane(self):
        self.open_session()
        separator = self.page.get_by_role("separator", name="调整 AI 助手宽度")
        pane = self.page.locator(".workspace-session.active .ai-pane")
        for layout in ["narrow", "wide"]:
            if layout == "narrow":
                self.drag_ai_pane_to_width(300)
                expect(pane).to_have_css("width", "300px")
            else:
                separator.press("End")
                expect(pane).not_to_have_css("width", "300px")
            overflowing_controls = pane.evaluate("""pane => {
                const bounds = pane.getBoundingClientRect();
                const selectors = ['.composer-add-button', '.approval-policy-control', '.composer-model-trigger', '.send-button'];
                return selectors.filter(selector => {
                    const box = pane.querySelector(selector).getBoundingClientRect();
                    return box.left < bounds.left || box.right > bounds.right;
                });
            }""")
            self.assertEqual(overflowing_controls, [])
            pane.get_by_role("button", name="选择模型：").click()
            picker = pane.get_by_role("dialog", name="选择对话模型")
            expect(picker).to_be_visible()
            self.assertTrue(picker.evaluate("""picker => {
                const bounds = picker.closest('.ai-pane').getBoundingClientRect();
                const box = picker.getBoundingClientRect();
                return box.left >= bounds.left && box.right <= bounds.right;
            }"""))
            pane.screenshot(path=str(OUTPUT / f"ai-composer-{layout}.png"))
            self.page.keyboard.press("Escape")

    def test_ai_model_picker_fits_minimum_window_with_multiline_draft(self):
        self.open_session()
        self.mock_ai()
        self.page.get_by_role("button", name="助手设置", exact=True).click()
        self.page.get_by_role("button", name="获取模型", exact=True).click()
        for index in range(40):
            self.page.get_by_role("button", name=f"review-model-{index}", exact=True).click()
        self.page.get_by_role("button", name="保存设置", exact=True).click()
        self.page.get_by_role("button", name="关闭设置", exact=True).click()
        self.page.set_viewport_size({"width": 960, "height": 620})
        pane = self.page.locator(".workspace-session.active .ai-pane")
        draft = pane.get_by_role("textbox", name="给 AI 助手发送消息")
        draft.fill("\n".join(["等待发送的排查信息"] * 14))
        pane.get_by_role("button", name="选择模型：").click()
        search = pane.get_by_role("textbox", name="搜索模型 ID")
        expect(pane.get_by_role("button", name="review-model-39", exact=True)).to_be_attached()
        for width, height in [(960, 620), (1440, 900), (960, 620)]:
            self.page.set_viewport_size({"width": width, "height": height})
            expect(search).to_be_in_viewport()
            expect(search).to_be_focused()
            self.page.wait_for_function("""() => {
                const picker = document.querySelector('.composer-model-popover').getBoundingClientRect();
                return picker.top >= 0 && picker.bottom <= innerHeight && picker.right <= innerWidth;
            }""")
        self.page.screenshot(path=str(OUTPUT / "ai-model-minimum-window.png"))
        search.fill("review-model-39")
        search.press("Enter")
        expect(draft).to_have_value("\n".join(["等待发送的排查信息"] * 14))
        pane.get_by_role("button", name="完成", exact=True).click()
        expect(pane.get_by_role("button", name="选择模型：review-model-39")).to_be_focused()

    def test_ai_running_messages_queue_by_default_with_per_message_settings(self):
        self.open_session()
        self.mock_ai()
        pane = self.page.locator(".workspace-session.active .ai-pane")
        draft = pane.get_by_role("textbox", name="给 AI 助手发送消息")
        self.send_ai(pane, "第一项任务")
        self.page.evaluate("window.emitAi({ type: 'text_delta', delta: '正在检查服务器。' })")
        expect(draft).to_be_enabled()
        expect(pane.get_by_label("发送方式", exact=True)).to_have_count(0)
        draft.fill("第二项任务")
        draft.press("Alt+Enter")
        self.open_model_picker(pane)
        pane.get_by_label("思考强度", exact=True).select_option("high")
        pane.get_by_role("button", name="完成", exact=True).click()
        draft.fill("第三项任务")
        pane.get_by_role("button", name="加入队列", exact=True).click()
        queue = pane.get_by_role("region", name="待发送消息队列")
        expect(queue.locator("li")).to_have_count(2)
        self.assertEqual(self.page.evaluate("window.aiCalls.filter(c => c.command === 'run_ai_agent').length"), 1)
        self.assertEqual(self.page.evaluate("window.aiCalls.filter(c => c.command === 'cancel_ai_run').length"), 0)
        self.page.screenshot(path=str(OUTPUT / "ai-queued-messages.png"))
        self.page.evaluate("window.finishAi({ content: '第一项完成' })")
        self.page.wait_for_function("window.aiCalls.filter(c => c.command === 'run_ai_agent').length === 2")
        request = self.page.evaluate("window.aiRun")
        self.assertEqual(request["messages"][-1]["content"], "第二项任务")
        self.assertEqual(request["config"]["reasoningEffort"], "auto")
        expect(queue.locator("li")).to_have_count(1)
        self.page.evaluate("window.finishAi({ content: '第二项完成' })")
        self.page.wait_for_function("window.aiCalls.filter(c => c.command === 'run_ai_agent').length === 3")
        request = self.page.evaluate("window.aiRun")
        self.assertEqual(request["messages"][-1]["content"], "第三项任务")
        self.assertEqual(request["config"]["reasoningEffort"], "high")
        expect(queue).to_have_count(0)
        self.finish_ai(pane)

    def test_ai_long_pending_message_keeps_actions_available(self):
        self.open_session()
        self.mock_ai()
        pane = self.page.locator(".workspace-session.active .ai-pane")
        draft = pane.get_by_role("textbox", name="给 AI 助手发送消息")
        self.send_ai(pane, "当前任务")
        prompt = "下载 https://example.test/" + "a" * 4096 + "\n保留这一行"
        draft.fill(prompt)
        draft.press("Enter")
        queue = pane.get_by_role("region", name="待发送消息队列")
        row = queue.get_by_role("listitem")
        for width in [620, 300, 180]:
            self.drag_ai_pane_to_width(width)
            expect(pane).to_have_css("width", f"{width}px")
            expect(row.get_by_role("button")).to_have_count(3)
            self.assertEqual(row.evaluate("""row => {
                const bounds = row.getBoundingClientRect();
                const preview = row.querySelector('strong').getBoundingClientRect();
                const lineCenter = preview.top + preview.height / 2;
                return Array.from(row.querySelectorAll('button')).filter(button => {
                    const box = button.getBoundingClientRect();
                    return box.left < preview.right || box.right > bounds.right
                        || Math.abs(box.top + box.height / 2 - lineCenter) > 1;
                }).map(button => button.title);
            }"""), [])
            action_label = row.locator(".ai-pending-text-action span").first
            if width == 180:
                expect(action_label).to_be_hidden()
            else:
                expect(action_label).to_be_visible()
        self.assertLess(len(row.locator("strong").inner_text()), 200)
        row.get_by_role("button", name="编辑：").click()
        editor = row.get_by_role("textbox", name="编辑排队消息", exact=True)
        expect(editor).to_have_value(prompt)
        editor.fill(prompt + "\n修改内容")
        row.get_by_role("button", name="保存编辑", exact=True).click()
        row.get_by_role("button", name="编辑：").click()
        expect(editor).to_have_value(prompt + "\n修改内容")
        row.get_by_role("button", name="取消编辑", exact=True).click()
        row.get_by_role("button", name="移除待发送消息：").click()
        expect(queue).to_have_count(0)
        self.finish_ai(pane)

    def test_ai_edit_pending_message_keeps_order_and_composer_draft(self):
        self.open_session()
        self.mock_ai()
        pane = self.page.locator(".workspace-session.active .ai-pane")
        draft = pane.get_by_role("textbox", name="给 AI 助手发送消息")
        self.send_ai(pane, "当前任务")
        for text in ["排队 A", "排队 B", "排队 C"]:
            draft.fill(text)
            draft.press("Enter")
        draft.fill("保留输入框中的草稿")
        queue = pane.get_by_role("region", name="待发送消息队列")
        expect(queue.locator("li")).to_have_count(3)
        self.drag_ai_pane_to_width(300)
        queue.get_by_role("button", name="编辑：排队 B", exact=True).click()
        editor = queue.get_by_role("textbox", name="编辑排队消息", exact=True)
        expect(editor).to_be_focused()
        editor.fill("取消这次修改")
        editor.press("Escape")
        expect(queue.get_by_role("button", name="编辑：排队 B", exact=True)).to_be_focused()
        expect(draft).to_have_value("保留输入框中的草稿")
        queue.get_by_role("button", name="编辑：排队 B", exact=True).click()
        editor.fill("排队 B 修改后\n补充排查范围")
        pane.screenshot(path=str(OUTPUT / "ai-edit-queued-message.png"))
        self.page.evaluate("window.finishAi({ content: '当前任务完成' })")
        self.page.wait_for_function("window.aiCalls.filter(c => c.command === 'run_ai_agent').length === 2")
        self.assertEqual(self.page.evaluate("window.aiRun.messages.at(-1).content"), "排队 A")
        self.finish_ai(pane)
        expect(editor).to_have_value("排队 B 修改后\n补充排查范围")
        expect(queue.locator("li")).to_have_count(2)
        self.assertEqual(self.page.evaluate("window.aiCalls.filter(c => c.command === 'run_ai_agent').length"), 2)
        queue.get_by_role("button", name="保存编辑", exact=True).click()
        self.page.wait_for_function("window.aiCalls.filter(c => c.command === 'run_ai_agent').length === 3")
        self.assertEqual(self.page.evaluate("window.aiRun.messages.at(-1).content"), "排队 B 修改后\n补充排查范围")
        expect(draft).to_have_value("保留输入框中的草稿")
        expect(draft).to_be_focused()
        expect(queue.locator("li")).to_have_count(1)
        self.page.evaluate("window.finishAi({ content: 'B 完成' })")
        self.page.wait_for_function("window.aiCalls.filter(c => c.command === 'run_ai_agent').length === 4")
        self.assertEqual(self.page.evaluate("window.aiRun.messages.at(-1).content"), "排队 C")
        self.finish_ai(pane)
        expect(queue).to_have_count(0)
        expect(draft).to_have_value("保留输入框中的草稿")

    def test_ai_correction_waits_for_stop_and_preserves_queued_messages(self):
        self.open_session()
        self.mock_ai()
        pane = self.page.locator(".workspace-session.active .ai-pane")
        draft = pane.get_by_role("textbox", name="给 AI 助手发送消息")
        self.send_ai(pane, "检查服务")
        self.page.evaluate("window.emitAi({ type: 'text_delta', delta: '已完成初步检查。' }); window.aiDeferCancel = true")
        draft.fill("稍后检查日志")
        draft.press("Enter")
        draft.fill("先检查数据库")
        pane.get_by_role("button", name="加入队列", exact=True).click()
        queue = pane.get_by_role("region", name="待发送消息队列")
        expect(queue.locator("li")).to_have_count(2)
        queue.get_by_role("button", name="引导：先检查数据库", exact=True).click()
        expect(pane.get_by_role("button", name="停止助手", exact=True)).to_be_disabled()
        self.assertEqual(self.page.evaluate("window.aiCalls.filter(c => c.command === 'run_ai_agent').length"), 1)
        self.page.evaluate("window.finishCancel()")
        self.page.wait_for_function("window.aiCalls.filter(c => c.command === 'run_ai_agent').length === 2")
        request = self.page.evaluate("window.aiRun")
        self.assertEqual(request["messages"][-1]["content"], "先检查数据库")
        self.assertIn("已完成初步检查", request["messages"][-2]["content"])
        expect(pane.get_by_role("region", name="待发送消息队列").locator("li")).to_have_count(1)
        self.page.evaluate("window.finishAi({ content: '数据库已检查' })")
        self.page.wait_for_function("window.aiCalls.filter(c => c.command === 'run_ai_agent').length === 3")
        self.assertEqual(self.page.evaluate("window.aiRun.messages.at(-1).content"), "稍后检查日志")
        self.finish_ai(pane)

    def test_ai_stop_pauses_queue_and_new_conversation_discards_pending_work(self):
        self.open_session()
        self.mock_ai()
        pane = self.page.locator(".workspace-session.active .ai-pane")
        draft = pane.get_by_role("textbox", name="给 AI 助手发送消息")
        self.send_ai(pane, "当前任务")
        for text in ["保留任务", "删除任务"]:
            draft.fill(text)
            draft.press("Enter")
        pane.get_by_role("button", name="停止助手", exact=True).click()
        expect(pane.get_by_role("button", name="继续队列", exact=True)).to_be_visible()
        pane.get_by_role("button", name="移除待发送消息：删除任务", exact=True).click()
        self.assertEqual(self.page.evaluate("window.aiCalls.filter(c => c.command === 'run_ai_agent').length"), 1)
        pane.get_by_role("button", name="继续队列", exact=True).click()
        self.page.wait_for_function("window.aiCalls.filter(c => c.command === 'run_ai_agent').length === 2")
        self.assertEqual(self.page.evaluate("window.aiRun.messages.at(-1).content"), "保留任务")
        draft.fill("不应带入新会话")
        draft.press("Enter")
        pane.get_by_role("button", name="新建会话", exact=True).click()
        expect(pane.get_by_role("region", name="待发送消息队列")).to_have_count(0)
        expect(pane.get_by_role("button", name="停止助手", exact=True)).to_have_count(0)
        expect(pane.locator(".ai-message")).to_have_count(0)
        self.assertEqual(self.page.evaluate("window.aiCalls.filter(c => c.command === 'run_ai_agent').length"), 2)

    def test_ai_history_preserves_drafts_and_confirms_deletion(self):
        self.open_session()
        self.mock_ai()
        pane = self.page.locator(".workspace-session.active .ai-pane")
        draft = pane.get_by_role("textbox", name="给 AI 助手发送消息")
        history = pane.get_by_role("button", name="历史会话", exact=True)
        new = pane.get_by_role("button", name="新建会话", exact=True)
        draft.fill("新会话尚未发送的草稿")
        new.click()
        expect(draft).to_have_value("新会话尚未发送的草稿")
        self.send_ai(pane, "第一轮排查")
        self.finish_ai(pane)
        draft.fill("第一轮未发送的补充信息")
        history.click()
        pane.locator(".ai-history-select").first.click()
        expect(draft).to_have_value("第一轮未发送的补充信息")
        expect(draft).to_be_focused()
        new.click()
        expect(draft).to_have_value("")
        draft.fill("新会话的另一份草稿")
        history.click()
        pane.locator(".ai-history-select").first.click()
        expect(draft).to_have_value("第一轮未发送的补充信息")
        new.click()
        expect(draft).to_have_value("新会话的另一份草稿")
        self.send_ai(pane, "第二轮排查")
        self.finish_ai(pane)
        draft.fill("第二轮的草稿")
        history.click()
        pane.locator(".ai-history-select").filter(has_text="第一轮排查").click()
        expect(draft).to_have_value("第一轮未发送的补充信息")
        history.click()
        pane.locator(".ai-history-select").first.focus()
        self.page.keyboard.press("Escape")
        expect(history).to_be_focused()
        history.click()
        item = pane.locator(".ai-history-item").filter(has_text="第一轮排查")
        delete = item.get_by_role("button", name="删除会话：第一轮排查", exact=True)
        delete.click()
        expect(pane.locator(".ai-history-item")).to_have_count(2)
        expect(pane.locator(".ai-message")).to_have_count(2)
        expect(item.get_by_role("button", name="取消删除", exact=True)).to_be_focused()
        pane.screenshot(path=str(OUTPUT / "ai-history-delete-confirm.png"))
        self.page.keyboard.press("Escape")
        expect(delete).to_be_focused()
        expect(pane.get_by_role("dialog", name="AI 历史会话")).to_be_visible()
        delete.click()
        item.get_by_role("button", name="确认删除", exact=True).click()
        expect(pane.locator(".ai-history-item")).to_have_count(1)
        expect(pane.locator(".ai-history-select").first).to_be_focused()
        expect(pane.locator(".ai-message")).to_have_count(0)
        pane.locator(".ai-history-select").first.click()
        expect(draft).to_have_value("第二轮的草稿")

    def test_ai_attachment_upload_keeps_its_original_draft(self):
        self.open_session()
        self.mock_ai()
        pane = self.page.locator(".workspace-session.active .ai-pane")
        self.send_ai(pane, "带附件的排查")
        self.finish_ai(pane)
        draft = pane.get_by_role("textbox", name="给 AI 助手发送消息")
        draft.fill("请查看附件")
        self.page.evaluate("window.aiDeferUpload = true")
        pane.locator('input[type="file"]').set_input_files({"name": "review.png", "mimeType": "image/png", "buffer": bytes.fromhex("89504e470d0a1a0a")})
        expect(pane.locator(".attachment-reference.uploading")).to_be_visible()
        pane.get_by_role("button", name="新建会话", exact=True).click()
        expect(pane.locator(".attachment-reference")).to_have_count(0)
        self.page.evaluate("window.finishUpload({ remotePath: '/tmp/review.png', size: 8 })")
        expect(pane.locator(".attachment-reference")).to_have_count(0)
        pane.get_by_role("button", name="历史会话", exact=True).click()
        pane.locator(".ai-history-select").first.click()
        expect(draft).to_have_value("请查看附件")
        expect(pane.locator(".attachment-reference.ready")).to_contain_text("/tmp/review.png")
        expect(pane.get_by_role("button", name="发送", exact=True)).to_be_enabled()

    def test_ai_stream_failure_shows_cause_and_restores_request_for_editing(self):
        self.page.clock.install()
        self.open_session()
        self.mock_ai()
        pane = self.page.locator(".workspace-session.active .ai-pane")
        self.send_ai(pane, "分析当前部署")
        self.page.evaluate("window.emitAi({ type: 'text_delta', delta: '磁盘检查完成，正在检查服务。' })")
        self.page.evaluate("window.failAi('HTTP 429: 请求过多，请稍后重试')")
        error = pane.locator(".ai-error-feedback")
        expect(error).to_contain_text("HTTP 429")
        expect(error).to_contain_text("5 秒后自动重试")
        expect(pane.locator(".markdown-body")).to_contain_text("磁盘检查完成")
        expect(pane.locator(".ai-status")).to_contain_text("请求过多")
        draft = pane.get_by_role("textbox", name="给 AI 助手发送消息")
        draft.fill("已有的新草稿")
        edit = error.get_by_role("button", name="重新编辑请求", exact=True)
        expect(edit).to_be_disabled()
        draft.fill("")
        edit.click()
        expect(draft).to_have_value("分析当前部署")
        expect(draft).to_be_focused()
        self.page.clock.run_for(6_000)
        self.assertEqual(self.page.evaluate("window.aiCalls.filter(c => c.command === 'run_ai_agent').length"), 1)
        pane.screenshot(path=str(OUTPUT / "ai-stream-failure.png"))

    def test_ai_failure_retries_after_five_seconds_and_can_be_cancelled(self):
        self.page.clock.install()
        self.open_session()
        self.mock_ai()
        pane = self.page.locator(".workspace-session.active .ai-pane")
        self.send_ai(pane, "检查服务状态")
        original = self.page.evaluate("window.aiRun")
        raw_error = 'HTTP 503\n{"error":{"message":"upstream unavailable","request_id":"req-123"}}'
        self.page.evaluate("error => window.failAi(error)", raw_error)
        error = pane.locator(".ai-error-feedback")
        expect(error).to_have_attribute("role", "alert")
        expect(error).to_contain_text(raw_error)
        expect(error).to_contain_text("5 秒后自动重试")
        pane.screenshot(path=str(OUTPUT / "ai-retry-countdown.png"))
        self.page.clock.run_for(4_000)
        expect(error).to_contain_text("1 秒后自动重试")
        self.assertEqual(self.page.evaluate("window.aiCalls.filter(c => c.command === 'run_ai_agent').length"), 1)
        self.page.clock.run_for(1_000)
        expect(pane.get_by_role("button", name="停止助手")).to_be_visible()
        retried = self.page.evaluate("window.aiRun")
        self.assertEqual(retried["messages"], original["messages"])
        self.assertEqual(retried["conversationId"], original["conversationId"])
        self.assertNotEqual(retried["runId"], original["runId"])
        self.page.evaluate("window.failAi('connection reset by peer')")
        expect(error).to_contain_text("5 秒后自动重试")
        error.get_by_role("button", name="取消自动重试", exact=True).click()
        self.page.clock.run_for(10_000)
        expect(error).to_contain_text("connection reset by peer")
        expect(error).not_to_contain_text("秒后自动重试")
        self.assertEqual(self.page.evaluate("window.aiCalls.filter(c => c.command === 'run_ai_agent').length"), 2)

    def test_ai_long_turn_keeps_history_and_only_renders_nearby_steps(self):
        self.open_session()
        self.mock_ai()
        pane = self.page.locator(".workspace-session.active .ai-pane")
        messages = pane.locator(".ai-messages")
        self.send_ai(pane, "检查日志")
        self.page.evaluate(r"""() => {
            window.emitAi({type: 'run_started'});
            window.report = '';
            for (let i = 0; i < 100; i++) {
                const delta = '检查 **目录 ' + i + '**\n\n';
                window.report += delta;
                window.emitAi({type: 'text_delta', delta});
                const call = { actionId: 't' + i, command: 'ls /var/log/' + i,
                    startedAt: Date.now(), tool: 'exec_command' };
                window.emitAi({...call, type: 'tool_started', arguments: {}});
                window.emitAi({...call, type: 'tool_finished', completedAt: Date.now(),
                    status: 'completed', exitCode: 0, output: '日志'.repeat(4096) + '结束' + i});
            }
        }""")
        last = messages.get_by_text("ls /var/log/99", exact=True)
        expect(last).to_be_in_viewport()
        self.assertLess(messages.locator(".tool-call").count(), 30)
        expect(messages.locator(".tool-call pre")).to_have_count(0)
        messages.evaluate("e => e.scrollTop = 0")
        expect(messages.get_by_text("目录 0", exact=True)).to_be_in_viewport()
        first = messages.locator(".tool-call").first
        first.get_by_role("button", name="展开工具执行区域").click()
        expect(first.locator("pre")).to_have_text("日志" * 4096 + "结束0")
        self.page.evaluate("""() => {
            window.emitAi({type: 'text_delta', delta: '检查'});
            window.emitAi({type: 'text_delta', delta: '完成'});
            window.finishAi({content: window.report + '检查完成'});
        }""")
        expect(pane.locator(".ai-run-status")).to_have_attribute("data-state", "completed")
        expect(messages.get_by_text("目录 0", exact=True)).to_be_in_viewport()
        messages.evaluate("e => e.scrollTop = e.scrollHeight")
        expect(messages.get_by_text("检查完成", exact=True)).to_be_in_viewport()
        expect(messages.locator(".tool-call pre")).to_have_count(0)
        messages.get_by_role("button", name="复制消息", exact=True).last.click()
        self.assertTrue(self.page.evaluate("async () => await navigator.clipboard.readText() === window.report + '检查完成'"))
        messages.evaluate("e => e.scrollTop = 0")
        expect(first.locator("pre")).to_have_text("日志" * 4096 + "结束0")
        first.get_by_role("button", name="折叠工具执行区域").click()
        expect(messages.locator(".tool-call pre")).to_have_count(0)
        self.send_ai(pane, "继续查看")
        expect(messages.get_by_text("继续查看", exact=True)).to_be_in_viewport()
        self.assertTrue(self.page.evaluate("window.aiRun.messages[1].content === window.report + '检查完成'"))
        self.finish_ai(pane)
        pane.get_by_role("button", name="新建会话").click()
        pane.get_by_role("button", name="历史会话").click()
        pane.locator(".ai-history-select").first.click()
        expect(messages.get_by_text("继续查看", exact=True)).to_be_in_viewport()
        self.assertLess(messages.locator(".tool-call").count(), 30)

    def test_ai_stream_follows_the_bottom_when_the_composer_grows(self):
        self.open_session()
        self.mock_ai()
        pane = self.page.locator(".workspace-session.active .ai-pane")
        messages = pane.locator(".ai-messages")
        self.send_ai(pane, "分析目录")
        self.page.evaluate(r"""window.emitAi({type: 'text_delta', delta: '第一批内容\n\n'.repeat(40) + '**第一批结束**'})""")
        expect(messages.get_by_text("第一批结束", exact=True)).to_be_in_viewport()
        draft = pane.get_by_role("textbox", name="给 AI 助手发送消息")
        draft.fill("正在输入下一条消息\n" * 6)
        draft.press_sequentially("new message")
        self.page.evaluate(r"""window.emitAi({type: 'text_delta', delta: '\n\n第二批内容\n\n'.repeat(20) + '**第二批结束**'})""")
        expect(messages.get_by_text("第二批结束", exact=True)).to_be_in_viewport()
        messages.evaluate("e => e.scrollTop = 0")
        expect(messages.get_by_text("分析目录", exact=True)).to_be_in_viewport()
        draft.fill("")
        self.finish_ai(pane)
        expect(messages.get_by_text("分析目录", exact=True)).to_be_in_viewport()

    def test_ai_long_code_stream_finishes_as_copyable_markdown(self):
        self.open_session()
        self.mock_ai()
        pane = self.page.locator(".workspace-session.active .ai-pane")
        self.send_ai(pane, "查看脚本")
        self.page.evaluate(r"""() => {
            window.script = 'echo "检查日志"\n'.repeat(2000);
            window.response = '脚本如下\n\n```bash\n' + window.script + '```\n\n**完成**';
            window.emitAi({type: 'text_delta', delta: window.response});
        }""")
        expect(pane.locator(".assistant .plain-text")).to_contain_text("**完成**")
        self.page.evaluate("window.finishAi({content: window.response})")
        expect(pane.locator(".markdown-body strong")).to_have_text("完成")
        expect(pane.locator(".markdown-body strong")).to_be_in_viewport()
        expect(pane.locator(".markdown-code .token")).to_have_count(0)
        pane.get_by_role("button", name="复制代码").click()
        self.assertTrue(self.page.evaluate("async () => await navigator.clipboard.readText() === window.script.trimEnd()"))

    def test_ai_links_open_the_default_browser_or_current_session_files(self):
        self.open_session()
        self.mock_ai()
        self.page.evaluate("""() => {
            const invoke = window.__TAURI_INTERNALS__.invoke;
            window.__TAURI_INTERNALS__.invoke = async (command, args) => {
                const result = invoke(command, args);
                if (command === 'locate_remote_path') {
                    const directory = '/tmp/release.d';
                    const file = directory + '/升级 包#1';
                    if (args.path.endsWith('/missing')) throw '远程路径不存在';
                    return {
                        directory,
                        files: [{ name: '升级 包#1', path: file, isDir: false, size: 42, permissions: '-rw-------' }],
                        selectedFile: args.path === file ? file : null,
                    };
                }
                if (command === 'get_system_file_icons') return [];
                if (command === 'plugin:opener|open_url' && args.url.startsWith('http:')) throw '系统无法打开网址';
                return result;
            };
        }""")
        pane = self.page.locator(".workspace-session.active .ai-pane")
        markdown = (
            "[金蝶管理中心](https://mc.example.test:8443/login?from=ssh#main)\n\n"
            "[HTTP 页面](http://127.0.0.1:18080/)\n\n"
            "[发布目录](/tmp/release.d)\n\n"
            "[升级文件](file:///tmp/release.d/%E5%8D%87%E7%BA%A7%20%E5%8C%85%231)\n\n"
            "[缺失文件](./missing)\n\n"
            "[未知协议](javascript:alert%281%29)"
        )
        self.send_ai(pane, "查看升级目录")
        self.page.evaluate("content => window.finishAi({ content })", markdown)
        pane.get_by_role("link", name="金蝶管理中心").press("Enter")
        self.assertEqual(len(self.context.pages), 1)
        self.assertEqual(self.page.evaluate("""window.aiCalls.find(c => c.command === 'plugin:opener|open_url').args.url"""),
                         "https://mc.example.test:8443/login?from=ssh#main")
        pane.get_by_role("link", name="HTTP 页面").click()
        expect(pane.get_by_role("alert")).to_contain_text("系统无法打开网址")
        expect(pane.get_by_role("link", name="未知协议")).to_have_count(0)

        dock = self.page.get_by_label("系统工具")
        path = dock.get_by_label("远程路径")
        expect(path).to_be_hidden()
        pane.get_by_role("button", name="发布目录").click()
        expect(path).to_have_value("/tmp/release.d")
        expect(path).to_be_visible()
        expect(dock.locator("tr.selected")).to_have_count(0)
        dock.get_by_label("筛选文件").fill("其他文件")
        pane.get_by_role("button", name="升级文件").click()
        selected = dock.locator("tr.selected")
        expect(selected).to_have_count(1)
        expect(selected).to_contain_text("升级 包#1")

        pane.get_by_role("button", name="缺失文件").click()
        expect(dock.locator(".pane-error")).to_contain_text("远程路径不存在")
        expect(path).to_have_value("/tmp/release.d")
        requests = self.page.evaluate("""window.aiCalls.filter(c => c.command === 'locate_remote_path')
            .map(c => [c.args.server.host, c.args.path])""")
        self.assertEqual(requests, [
            ["127.0.0.1", "/tmp/release.d"],
            ["127.0.0.1", "/tmp/release.d/升级 包#1"],
            ["127.0.0.1", "/tmp/release.d/./missing"],
        ])

    def test_ai_approval_announces_pending_state_and_uses_readable_text(self):
        self.open_session()
        self.mock_ai()
        self.page.set_viewport_size({"width": 960, "height": 620})
        pane = self.page.locator(".workspace-session.active .ai-pane")
        self.send_ai(pane, "检查服务状态")
        focus = pane.get_by_role("button", name="历史会话", exact=True)
        focus.focus()
        self.page.evaluate("window.emitAi({ type: 'approval_required', approvalId: 'approval', actionId: 'tool', tool: 'exec_command', command: 'systemctl restart example-service', reason: '重启服务以应用新配置', arguments: {} })")
        expect(pane.locator(".ai-status")).to_contain_text("需要你批准执行命令")
        expect(pane.locator(".ai-run-status")).to_have_attribute("data-state", "approval")
        expect(pane.locator(".ai-run-status-copy strong")).to_have_text("等待审批")
        expect(pane.locator(".ai-status")).to_have_attribute("aria-live", "polite")
        expect(focus).to_be_focused()
        expect(pane.locator(".thinking-progress")).to_have_count(0)
        sizes = pane.locator(".approval-call > code, .approval-call > p, .approval-call-actions button").evaluate_all("els => els.map(e => parseFloat(getComputedStyle(e).fontSize))")
        self.assertTrue(all(size >= 12 for size in sizes), sizes)
        self.assertFalse(pane.locator(".approval-call").evaluate("e => e.scrollWidth > e.clientWidth"))
        pane.screenshot(path=str(OUTPUT / "ai-approval-readable.png"))
        self.page.evaluate("window.aiDeferApproval = true")
        pane.get_by_role("button", name="批准并继续", exact=True).click()
        expect(pane.locator(".ai-run-status")).to_have_attribute("data-state", "reviewing")
        self.page.evaluate("window.finishApproval(null)")
        expect(pane.locator(".ai-status")).to_contain_text("正在执行任务")
        self.finish_ai(pane)
        expect(pane.locator(".ai-status")).to_contain_text("已完成回复")

    def test_ai_run_status_tracks_activity_elapsed_time_and_terminal_states(self):
        self.page.clock.install()
        self.open_session()
        self.mock_ai()
        self.page.set_viewport_size({"width": 960, "height": 620})
        pane = self.page.locator(".workspace-session.active .ai-pane")
        status = pane.get_by_role("group", name="助手运行状态", exact=True)
        expect(status).to_have_attribute("data-state", "idle")
        expect(status.locator(".ai-run-elapsed")).to_have_count(0)
        self.send_ai(pane, "查看服务运行状态")
        expect(status).to_have_attribute("data-state", "starting")
        self.page.evaluate("window.emitAi({ type: 'run_started' })")
        expect(status).to_have_attribute("data-state", "thinking")
        self.page.evaluate("window.emitAi({ type: 'reasoning_delta', delta: '先检查进程和服务状态。' })")
        expect(status).to_have_attribute("data-state", "thinking")
        self.page.evaluate("window.emitAi({ type: 'text_delta', delta: '开始检查服务。' })")
        expect(status).to_have_attribute("data-state", "responding")
        self.page.evaluate("window.emitAi({ type: 'tool_started', actionId: 'tool-1', tool: 'exec_command', command: 'systemctl status example-service', arguments: {}, startedAt: Date.now() })")
        expect(status).to_have_attribute("data-state", "executing")
        expect(status).to_contain_text("systemctl status example-service")
        self.page.clock.fast_forward(65_000)
        elapsed = status.locator(".ai-run-elapsed > span")
        minutes, seconds = map(int, elapsed.inner_text().split(":"))
        self.assertGreaterEqual(minutes * 60 + seconds, 65)
        self.assertFalse(status.evaluate("e => e.scrollWidth > e.clientWidth"))
        pane.screenshot(path=str(OUTPUT / "ai-run-status-executing.png"))
        self.page.evaluate("window.emitAi({ type: 'tool_finished', actionId: 'tool-1', tool: 'exec_command', command: 'systemctl status example-service', output: 'active (running)', exitCode: 0, status: 'completed', startedAt: Date.now() - 65000, completedAt: Date.now() })")
        expect(status).to_have_attribute("data-state", "thinking")
        tool = pane.locator(".tool-call")
        expect(tool.locator(".tool-call-preview")).to_have_text("systemctl status example-service")
        tool.get_by_role("button", name="展开工具执行区域").click()
        expect(tool.locator(".tool-call-body")).to_have_attribute("aria-hidden", "false")
        expect(tool.get_by_text("active (running)", exact=True)).to_be_visible()
        tool.get_by_role("button", name="折叠工具执行区域").click()
        expect(tool.locator(".tool-call-preview")).to_be_visible()
        self.page.evaluate("window.emitAi({ type: 'text_delta', delta: '服务运行正常。' })")
        expect(status).to_have_attribute("data-state", "responding")
        self.finish_ai(pane)
        expect(status).to_have_attribute("data-state", "completed")
        finished_elapsed = elapsed.inner_text()
        self.page.clock.fast_forward(3_000)
        expect(elapsed).to_have_text(finished_elapsed)
        self.send_ai(pane, "再次检查")
        self.page.evaluate("window.failAi('HTTP 429: 请稍后重试')")
        expect(status).to_have_attribute("data-state", "error")
        expect(status).to_contain_text("HTTP 429")
        self.send_ai(pane, "停止前的检查")
        self.page.evaluate("window.aiDeferCancel = true")
        stop = pane.get_by_role("button", name="停止助手", exact=True)
        stop.click()
        expect(status).to_have_attribute("data-state", "stopping")
        expect(stop).to_be_disabled()
        self.page.evaluate("window.finishCancel()")
        expect(status).to_have_attribute("data-state", "cancelled")
        pane.screenshot(path=str(OUTPUT / "ai-run-status-stopped.png"))

    def test_session_context_menu_uses_clicked_tab_and_preserves_retained_session(self):
        self.open_session()
        tabs = self.page.get_by_role("tab", selected=False)
        all_tabs = self.page.get_by_role("tab")
        draft = self.page.locator(".workspace-session.active .ai-pane textarea")
        draft.fill("保留的会话草稿")
        first_id = all_tabs.first.get_attribute("id")
        self.page.locator(".workspace-session.active .xterm").evaluate("e => e.dataset.retained = 'yes'")
        for _ in range(2):
            self.page.get_by_role("button", name="为当前服务器新建会话").click()
        active_id = self.page.get_by_role("tab", selected=True).get_attribute("id")
        tabs.first.click(button="right")
        expect(self.page.get_by_role("tab", selected=True)).to_have_attribute("id", active_id)
        expect(self.page.get_by_role("menuitem", name="关闭左侧标签页")).to_be_disabled()
        self.page.get_by_role("menuitem", name="新建同服务器会话").click()
        expect(all_tabs).to_have_count(4)
        all_tabs.last.click(button="right")
        self.page.get_by_role("menuitem", name="关闭当前标签页").click()
        expect(all_tabs).to_have_count(3)
        expect(self.page.get_by_role("tab", selected=True)).to_have_attribute("id", active_id)
        all_tabs.first.click(button="right")
        self.page.get_by_role("menuitem", name="关闭其他标签页").click()
        expect(all_tabs).to_have_count(1)
        expect(self.page.get_by_role("tab", selected=True)).to_have_attribute("id", first_id)
        expect(self.page.locator(".workspace-session.active .ai-pane textarea")).to_have_value("保留的会话草稿")
        expect(self.page.locator(".workspace-session.active .xterm")).to_have_attribute("data-retained", "yes")
        all_tabs.first.click(button="right")
        self.page.screenshot(path=str(OUTPUT / "session-context-menu.png"))
        for name in ["关闭其他标签页", "关闭左侧标签页", "关闭右侧标签页"]:
            expect(self.page.get_by_role("menuitem", name=name)).to_be_disabled()
        self.page.get_by_role("menuitem", name="关闭全部标签页").click()
        expect(all_tabs).to_have_count(0)
        expect(self.page.get_by_role("heading", name="选择一台服务器开始")).to_be_visible()
        expect(self.page.get_by_role("button", name="为当前服务器新建会话")).to_be_disabled()

    def test_session_context_menu_closes_left_right_and_inactive_tab(self):
        self.open_session()
        tabs = self.page.get_by_role("tab")
        for _ in range(3):
            self.page.get_by_role("button", name="为当前服务器新建会话").click()
        second_id = tabs.nth(1).get_attribute("id")
        tabs.nth(1).click(button="right")
        self.page.get_by_role("menuitem", name="关闭右侧标签页").click()
        expect(tabs).to_have_count(2)
        expect(self.page.get_by_role("tab", selected=True)).to_have_attribute("id", second_id)
        for _ in range(2):
            self.page.get_by_role("button", name="为当前服务器新建会话").click()
        third_id = tabs.nth(2).get_attribute("id")
        fourth_id = tabs.nth(3).get_attribute("id")
        tabs.nth(2).click(button="right")
        self.page.get_by_role("menuitem", name="关闭左侧标签页").click()
        expect(tabs).to_have_count(2)
        expect(tabs.first).to_have_attribute("id", third_id)
        expect(self.page.get_by_role("tab", selected=True)).to_have_attribute("id", fourth_id)
        tabs.first.click(button="right")
        self.page.get_by_role("menuitem", name="关闭当前标签页").click()
        expect(tabs).to_have_count(1)
        expect(self.page.get_by_role("tab", selected=True)).to_have_attribute("id", fourth_id)
        self.page.get_by_role("button", name="关闭会话 Sidebar preview 4", exact=True).click()
        expect(tabs).to_have_count(0)

    def test_session_context_menu_keyboard_dismissal_and_viewport_bounds(self):
        self.open_session()
        self.page.get_by_role("button", name="为当前服务器新建会话").click()
        tabs = self.page.get_by_role("tab")
        tabs.last.focus()
        tabs.last.press("Home")
        expect(tabs.first).to_be_focused()
        expect(tabs.first).to_have_attribute("aria-selected", "true")
        tabs.first.press("Shift+F10")
        menu = self.page.get_by_role("menu")
        expect(menu).to_be_visible()
        expect(self.page.get_by_role("menuitem", name="新建同服务器会话")).to_be_focused()
        menu.press("ArrowDown")
        expect(self.page.get_by_role("menuitem", name="关闭当前标签页")).to_be_focused()
        menu.press("End")
        expect(self.page.get_by_role("menuitem", name="关闭全部标签页")).to_be_focused()
        menu.press("Escape")
        expect(menu).to_have_count(0)
        expect(tabs.first).to_be_focused()
        tabs.first.press("ArrowLeft")
        expect(tabs.last).to_be_focused()
        tabs.last.press("Shift+F10")
        menu.press("Tab")
        expect(menu).to_have_count(0)
        expect(tabs.last).to_be_focused()
        tabs.last.click(button="right")
        self.page.get_by_role("heading", name="服务器", exact=True).click()
        expect(menu).to_have_count(0)
        self.page.set_viewport_size({"width": 960, "height": 620})
        self.page.evaluate("() => new Promise(requestAnimationFrame)")
        tabs.last.evaluate("e => e.dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 959, clientY: 619}))")
        expect(menu).to_be_visible()
        box = menu.bounding_box()
        self.assertGreaterEqual(box["x"], 0)
        self.assertGreaterEqual(box["y"], 0)
        self.assertLessEqual(box["x"] + box["width"], 960)
        self.assertLessEqual(box["y"] + box["height"], 620)
        self.page.screenshot(path=str(OUTPUT / "session-context-menu-edge.png"))
        self.page.set_viewport_size({"width": 1000, "height": 700})
        expect(menu).to_have_count(0)
        tabs.last.focus()
        tabs.last.press("Delete")
        expect(tabs).to_have_count(1)
        expect(tabs.first).to_be_focused()

    def test_ai_splitter_drags_to_both_workspace_edges(self):
        self.page.set_viewport_size({"width": 960, "height": 620})
        separator = self.page.get_by_role("separator", name="调整 AI 助手宽度")
        workspace = self.page.locator(".workspace")
        pane = workspace.locator(".workspace-session.active .ai-pane")
        # Read the settled layout after the viewport crosses a CSS breakpoint.
        self.page.evaluate("() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))")
        max_width = workspace.bounding_box()["width"] - separator.bounding_box()["width"]
        expect(separator).to_have_attribute("aria-valuemax", f"{max_width:g}")

        self.drag_ai_pane_to_width(0)
        expect(pane).to_have_css("width", "0px")
        self.drag_ai_pane_to_width(max_width)
        expect(pane).to_have_css("width", f"{max_width:g}px")
        self.drag_ai_pane_to_width(240)
        expect(pane).to_have_css("width", "240px")

        self.open_session()
        self.drag_ai_pane_to_width(max_width)
        expect(pane).to_have_css("width", f"{max_width:g}px")
        expect(workspace.locator(".operations-column")).to_be_hidden()
        separator.press("Home")
        expect(pane).to_have_css("width", "0px")
        expect(workspace.locator(".terminal-status")).to_be_visible()
        self.drag_ai_pane_to_width(300)
        expect(pane.get_by_role("textbox", name="给 AI 助手发送消息")).to_be_visible()

    def test_narrow_window_keeps_panels_inside_workspace(self):
        self.open_session()
        self.page.get_by_role("separator", name="调整侧边栏宽度").press("End")
        self.page.get_by_role("separator", name="调整 AI 助手宽度").press("End")
        for width in [1440, 1100, 960]:
            self.page.set_viewport_size({"width": width, "height": 700})
            for panel in ["server-sidebar", "snippet-sidebar", "transfer-sidebar"]:
                button = self.button(panel)
                if button.get_attribute("aria-expanded") != "true":
                    button.click()
                self.check_navigation()
                for selector in ["aside.server-sidebar", ".workspace-session.active .operations-column", ".workspace-session.active .ai-pane"]:
                    box = self.page.locator(selector).bounding_box()
                    self.assertGreaterEqual(box["x"], 0)
                    self.assertLessEqual(box["x"] + box["width"], width + 1)
        self.page.screenshot(path=str(OUTPUT / "narrow-960.png"))


if __name__ == "__main__":
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
    BASE_URL = f"http://127.0.0.1:{port}"
    OUTPUT.mkdir(parents=True, exist_ok=True)
    with (OUTPUT / "preview.log").open("w") as log:
        server = subprocess.Popen(
            [shutil.which("node"), str(ROOT / "node_modules/vite/bin/vite.js"), "preview", "--host", "127.0.0.1", "--port", str(port), "--strictPort"],
            cwd=ROOT, stdout=log, stderr=subprocess.STDOUT,
        )
        try:
            deadline = time.monotonic() + 20
            while True:
                try:
                    with urlopen(BASE_URL, timeout=1):
                        break
                except OSError:
                    if time.monotonic() >= deadline or server.poll() is not None:
                        raise RuntimeError(f"Preview failed; see {OUTPUT / 'preview.log'}")
                    time.sleep(0.2)
            unittest.main(verbosity=2)
        finally:
            server.terminate()
            server.wait(timeout=10)
