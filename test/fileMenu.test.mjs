import "./registerTs.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import React from "react";
import renderer, { act } from "react-test-renderer";
const { extractionFolder, FileContextMenu } = await import("../src/components/FileContextMenu.tsx");
const { directoryAfterPaste } = await import("../src/fileClipboard.ts");
const { FileActionDialog } = await import("../src/components/FileActionDialog.tsx");

test("archive targets keep compound extensions together and avoid occupied names", () => {
  for (const suffix of ["zip", "TAR", "TGZ", "tar.gz", "tar.xz", "tar.bz2", "tbz", "tbz2", "txz", "gz", "bz2", "xz"]) {
    const file = { name: "release.v2." + suffix };
    assert.equal(extractionFolder(file, []), "release.v2");
    assert.equal(extractionFolder(file, [{ name: "release.v2" }, { name: "release.v2 (2)" }]), "release.v2 (3)");
  }
  assert.equal(extractionFolder({ name: "folder.zip", isDir: true }, []), undefined);
  assert.equal(extractionFolder({ name: "notes.txt" }, []), undefined);
  assert.equal(extractionFolder({ name: "...zip" }, []), "解压文件");
});

test("right-click actions match the selected item and the blank area", () => {
  const actions = [];
  const labels = (file, canPaste = true) => {
    let root;
    act(() => { root = renderer.create(React.createElement(FileContextMenu, {
      menu: { file }, editable: false, canChange: true, canPaste, extractFolder: extractionFolder(file, []),
      onAction: (action) => actions.push(action),
    })); });
    const items = root.root.findAllByProps({ role: "menuitem" });
    const paste = items.find(item => item.props.title.startsWith("粘贴"));
    assert.equal(paste.props.disabled, !canPaste);
    items.filter(item => !item.props.disabled).forEach(item => item.props.onClick());
    const result = items.map(item => item.props.title);
    act(() => root.unmount());
    return result;
  };
  assert.ok(labels({ name: "demo.zip" }).includes("解压到 demo/"));
  for (const action of ["copy", "cut", "paste"]) assert.ok(actions.includes(action));
  assert.ok(labels({ name: "dir", isDir: true }).includes("粘贴到此文件夹"));
  assert.ok(labels().includes("粘贴"));
  assert.ok(!labels().includes("剪切"));
  labels(undefined, false);
  labels({ name: "file" }, false);
  assert.ok(actions.includes("extract"));
  assert.ok(actions.includes("delete"));
  assert.ok(labels({ name: "demo.zip", isDir: true }).includes("在新标签页打开"));
  assert.ok(labels().includes("新建文件"));
  assert.ok(!labels().includes("删除"));
});

test("cancel and Escape close the confirmation without invoking delete", () => {
  let closed = 0, deleted = 0, root;
  act(() => { root = renderer.create(React.createElement(FileActionDialog, {
    prompt: { title: "删除非空目录", path: "/data", confirmLabel: "全部删除", onConfirm: () => deleted++ },
    onClose: () => closed++,
  })); });
  root.root.findByProps({ type: "button" }).props.onClick();
  root.root.findByType("dialog").props.onCancel();
  assert.equal(closed, 2);
  assert.equal(deleted, 0);
  root.root.findByType("form").props.onSubmit({ preventDefault() {} });
  assert.equal(deleted, 1);
  act(() => root.unmount());
});

test("file lists follow moved folders and only refresh directories affected by a paste", () => {
  const move = { movedFrom: "/home/src", destination: "/data/src (2)" };
  assert.equal(directoryAfterPaste("/home", move), "/home");
  assert.equal(directoryAfterPaste("/data/", move), "/data");
  assert.equal(directoryAfterPaste("/home/src", move), "/data/src (2)");
  assert.equal(directoryAfterPaste("/home/src/empty", move), "/data/src (2)/empty");
  assert.equal(directoryAfterPaste("/home/src2", move), undefined);
  assert.equal(directoryAfterPaste("/home/src", { destination: "/data/src" }), undefined);
  assert.equal(directoryAfterPaste("/", { destination: "/note.txt" }), "/");
});
