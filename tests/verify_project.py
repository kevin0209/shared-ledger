#!/usr/bin/env python3
"""
shared-ledger 自動化完整性與契約驗證腳本
驗證項目：
1. PWA Manifest 與 Service Worker 離線快取清單完整性（確保 GitHub Pages 相對路徑 `./` 相容）
2. iOS / PWA PNG 圖示檔頭與尺寸規格 (180x180, 192x192, 512x512)
3. index.html DOM ID 與 app.js `getElementById` 100% 對齊（防止執行期 null 錯誤）
4. ES Modules `import` 與 `export` 符號 100% 對齊
5. 前端 `callGasApi` 呼叫之 `action` 與 `gas/Code.gs` 後端路由契約對齊
6. iOS Safari 防自動縮放規則檢查（input/select/textarea 字體 >= 16px）
"""

import json
import os
import re
import struct
import sys
import unittest
from html.parser import HTMLParser
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WEB_DIR = ROOT / "web"
GAS_DIR = ROOT / "gas"


class IdCollector(HTMLParser):
    def __init__(self):
        super().__init__()
        self.ids = set()

    def handle_starttag(self, tag, attrs):
        for k, v in attrs:
            if k == "id" and v:
                self.ids.add(v)


def extract_js_exports(js_text: str) -> set[str]:
    names = set()
    for m in re.finditer(
        r"\bexport\s+(?:async\s+)?(?:function|const|let|class)\s+([A-Za-z_$][\w$]*)",
        js_text,
    ):
        names.add(m.group(1))
    return names


def extract_js_imports(js_text: str) -> list[tuple[list[str], str]]:
    results = []
    for m in re.finditer(
        r"import\s*\{([^}]+)\}\s*from\s*['\"]([^'\"]+)['\"]",
        js_text,
        re.MULTILINE | re.DOTALL,
    ):
        raw_symbols = m.group(1)
        target = m.group(2)
        symbols = []
        for part in raw_symbols.split(","):
            clean = part.strip()
            if not clean:
                continue
            orig = clean.split(" as ")[0].strip()
            symbols.append(orig)
        results.append((symbols, target))
    return results


def verify_js_balanced_delimiters(source: str, filename: str = "<mem>") -> None:
    """檢查 JS / GAS 檔案中之括號、字串與巢狀樣板字面值 `${...}` 是否完全平衡閉合"""
    stack = []
    i = 0
    n = len(source)

    while i < n:
        ch = source[i]
        nxt = source[i + 1] if i + 1 < n else ""

        # 處理單行註解
        if ch == "/" and nxt == "/":
            nl = source.find("\n", i + 2)
            i = n if nl == -1 else nl + 1
            continue

        # 處理區塊註解
        if ch == "/" and nxt == "*":
            end = source.find("*/", i + 2)
            if end == -1:
                raise SyntaxError(f"{filename}: 未閉合的 /* 註解")
            i = end + 2
            continue

        # 處理單雙引號字串
        if ch in ("'", '"'):
            quote = ch
            i += 1
            while i < n:
                c = source[i]
                if c == "\\":
                    i += 2
                    continue
                if c == "\n":
                    raise SyntaxError(f"{filename}: 字串跨行未閉合 ({quote})")
                if c == quote:
                    i += 1
                    break
                i += 1
            else:
                raise SyntaxError(f"{filename}: 檔案結尾仍有未閉合字串 ({quote})")
            continue

        # 處理樣板字面值 `...`
        if ch == "`":
            stack.append("`")
            i += 1
            while i < n and stack and stack[-1] == "`":
                c = source[i]
                if c == "\\":
                    i += 2
                    continue
                if c == "`":
                    stack.pop()
                    i += 1
                    break
                if c == "$" and i + 1 < n and source[i + 1] == "{":
                    stack.append("${")
                    i += 2
                    break
                i += 1
            continue

        # 若從樣板插值 `${ ... }` 回到樣板字串
        if ch == "}" and stack and stack[-1] == "${":
            stack.pop()
            i += 1
            # 繼續掃描樣板字串後半段
            while i < n and stack and stack[-1] == "`":
                c = source[i]
                if c == "\\":
                    i += 2
                    continue
                if c == "`":
                    stack.pop()
                    i += 1
                    break
                if c == "$" and i + 1 < n and source[i + 1] == "{":
                    stack.append("${")
                    i += 2
                    break
                i += 1
            continue

        if ch in ("(", "[", "{"):
            stack.append(ch)
        elif ch in (")", "]", "}"):
            pairs = {")": "(", "]": "[", "}": "{"}
            if not stack or stack[-1] != pairs[ch]:
                raise SyntaxError(f"{filename}: 多餘或不匹配的閉合括號 '{ch}' (stack={stack})")
            stack.pop()

        i += 1

    if stack:
        raise SyntaxError(f"{filename}: 檔案結束時仍有未閉合結構 {stack}")


class TestSharedLedgerProject(unittest.TestCase):
    def test_manifest_and_icons(self):
        manifest_path = WEB_DIR / "manifest.webmanifest"
        self.assertTrue(manifest_path.is_file(), "缺少 manifest.webmanifest")
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))

        self.assertEqual(manifest["display"], "standalone")
        self.assertTrue(
            manifest["start_url"].startswith("./"),
            "start_url 必須使用相對路徑 `./` 以支援 GitHub Pages 子目錄",
        )

        expected_sizes = {"180x180": (180, 180), "192x192": (192, 192), "512x512": (512, 512)}
        seen_sizes = set()
        for icon in manifest["icons"]:
            src = icon["src"]
            self.assertTrue(src.startswith("./"), f"圖示路徑必須為相對路徑: {src}")
            icon_file = (WEB_DIR / src).resolve()
            self.assertTrue(icon_file.is_file(), f"找不到圖示檔案: {icon_file}")

            data = icon_file.read_bytes()
            self.assertEqual(data[:8], b"\x89PNG\r\n\x1a\n", f"非合法 PNG 檔案: {src}")
            w, h = struct.unpack("!II", data[16:24])
            size_key = icon["sizes"]
            seen_sizes.add(size_key)
            self.assertEqual((w, h), expected_sizes[size_key], f"{src} 尺寸不符")

        self.assertEqual(seen_sizes, set(expected_sizes.keys()))

    def test_service_worker_assets_exist_and_relative(self):
        sw_text = (WEB_DIR / "sw.js").read_text(encoding="utf-8")
        m = re.search(r"const\s+RELATIVE_ASSETS\s*=\s*\[(.*?)\];", sw_text, re.DOTALL)
        self.assertIsNotNone(m, "sw.js 缺少 RELATIVE_ASSETS 清單")
        assets = re.findall(r"['\"]([^'\"]+)['\"]", m.group(1))
        self.assertGreaterEqual(len(assets), 10)

        for rel in assets:
            self.assertTrue(rel.startswith("./"), f"Service Worker 資源須為相對路徑: {rel}")
            if rel != "./":
                target = (WEB_DIR / rel).resolve()
                self.assertTrue(target.is_file(), f"sw.js 快取目標不存在: {rel}")

    def test_dom_ids_match_between_html_and_js(self):
        html_text = (WEB_DIR / "index.html").read_text(encoding="utf-8")
        parser = IdCollector()
        parser.feed(html_text)
        html_ids = parser.ids

        app_js = (WEB_DIR / "js" / "app.js").read_text(encoding="utf-8")
        referenced_ids = set(re.findall(r"getElementById\(\s*['\"]([^'\"]+)['\"]\s*\)", app_js))
        self.assertGreater(len(referenced_ids), 25)

        missing = referenced_ids - html_ids
        self.assertEqual(missing, set(), f"app.js 引用了 index.html 不存在的 ID: {missing}")

        # 檢查底部導覽 data-tab 對應的 section ID 皆存在（含獨立「對帳」頁籤）
        tab_targets = set(re.findall(r'data-tab="([^"]+)"', html_text))
        self.assertEqual(tab_targets, {"tab-entry", "tab-history", "tab-reconcile", "tab-split", "tab-stats"})
        self.assertTrue(tab_targets.issubset(html_ids))

        # 檢查 Gmail 帳單對帳核心 UI 元件 ID 皆存在（含副信箱轉送腳本複製區塊）
        required_reconcile_ids = {
            "tab-reconcile",
            "btn-sync-gmail",
            "btn-open-bill-paste",
            "reconcile-list",
            "reconcile-summary-bar",
            "modal-bill-import",
            "modal-bill-paste",
            "cfg-gmail-query",
            "cfg-gmail-default-payer",
            "cfg-relay-member",
            "cfg-relay-label",
            "btn-copy-relay-code",
        }
        self.assertTrue(
            required_reconcile_ids.issubset(html_ids),
            f"index.html 缺少對帳功能必要 ID: {required_reconcile_ids - html_ids}",
        )

    def test_es_module_imports_and_exports_match(self):
        js_dir = WEB_DIR / "js"
        js_files = list(js_dir.glob("*.js"))
        self.assertEqual(len(js_files), 6)

        exports_map = {f.resolve(): extract_js_exports(f.read_text(encoding="utf-8")) for f in js_files}

        for jf in js_files:
            imports = extract_js_imports(jf.read_text(encoding="utf-8"))
            for symbols, rel_target in imports:
                target_path = (jf.parent / rel_target).resolve()
                self.assertIn(target_path, exports_map, f"{jf.name} 匯入不存在的模組 {rel_target}")
                missing_syms = set(symbols) - exports_map[target_path]
                self.assertEqual(
                    missing_syms,
                    set(),
                    f"{jf.name} 從 {target_path.name} 匯入了未定義的符號: {missing_syms}",
                )

    def test_frontend_and_gas_backend_contract(self):
        app_js = (WEB_DIR / "js" / "app.js").read_text(encoding="utf-8")
        code_gs = (GAS_DIR / "Code.gs").read_text(encoding="utf-8")
        appsscript = json.loads((GAS_DIR / "appsscript.json").read_text(encoding="utf-8"))

        self.assertEqual(appsscript["runtimeVersion"], "V8")
        self.assertEqual(appsscript["webapp"]["access"], "ANYONE_ANONYMOUS")

        fe_actions = set(re.findall(r"action:\s*['\"]([^'\"]+)['\"]", app_js))
        gs_actions = set(re.findall(r"action\s*===\s*['\"]([^'\"]+)['\"]", code_gs))
        self.assertTrue(fe_actions.issubset(gs_actions), f"GAS 未實作前端呼叫的 action: {fe_actions - gs_actions}")
        for required_action in ("syncGmailBills", "importManualBills", "updateBillStatus"):
            self.assertIn(required_action, fe_actions, f"app.js 尚未接線呼叫 {required_action}")
            self.assertIn(required_action, gs_actions, f"gas/Code.gs 未實作 {required_action}")

        sw_text = (WEB_DIR / "sw.js").read_text(encoding="utf-8")
        self.assertIn("./js/reconcile-core.js", sw_text, "sw.js 必須快取 ./js/reconcile-core.js")
        self.assertIn("./GmailRelay.gs.txt", sw_text, "sw.js 必須快取 ./GmailRelay.gs.txt")
        self.assertNotIn("shared-ledger-shell-v1", sw_text, "sw.js CACHE_NAME 應升版以刷新既有 PWA 快取")
        self.assertNotIn("shared-ledger-shell-v2", sw_text, "sw.js CACHE_NAME 應升版至 v3 以快取副信箱轉送腳本")

        # 確保 GAS 啟用 LockService 並限制 getReceiptImage 只能讀取已知收據檔案
        self.assertIn("LockService.getScriptLock()", code_gs)
        self.assertIn("isKnownReceiptFileId_", code_gs)
        self.assertIn("text/plain;charset=utf-8", (WEB_DIR / "js" / "api.js").read_text(encoding="utf-8"))
        self.assertEqual(
            (WEB_DIR / "Code.gs.txt").read_text(encoding="utf-8"),
            code_gs,
            "web/Code.gs.txt 必須與 gas/Code.gs 內容完全同步",
        )
        relay_gs = (GAS_DIR / "GmailRelay.gs").read_text(encoding="utf-8")
        self.assertEqual(
            (WEB_DIR / "GmailRelay.gs.txt").read_text(encoding="utf-8"),
            relay_gs,
            "web/GmailRelay.gs.txt 必須與 gas/GmailRelay.gs 內容完全同步",
        )
        self.assertIn("owner_member_id", app_js, "app.js 應在補登時優先套用 bill.owner_member_id")
        self.assertIn("source_account", app_js, "app.js 應於對帳卡片顯示副信箱來源標籤 source_account")
        self.assertIn("GmailRelay.gs.txt", app_js, "app.js 應支援一鍵複製副信箱轉送腳本 GmailRelay.gs.txt")

    def test_ios_safari_no_zoom_css_and_github_workflow(self):
        css_text = (WEB_DIR / "css" / "styles.css").read_text(encoding="utf-8")
        self.assertIn("font-size: 16px;", css_text)
        self.assertIn("safe-area-inset-bottom", css_text)
        self.assertIn("repeat(5, 1fr)", css_text, "底部導覽列應改為 5 欄以容納獨立「對帳」頁籤")

        wf_path = ROOT / ".github" / "workflows" / "deploy-pages.yml"
        self.assertTrue(wf_path.is_file(), "缺少 GitHub Pages workflow")
        wf_text = wf_path.read_text(encoding="utf-8")
        self.assertIn('path: "./web"', wf_text)
        self.assertIn("actions/deploy-pages@v4", wf_text)

    def test_all_js_and_gs_files_have_balanced_syntax(self):
        targets = list((WEB_DIR / "js").glob("*.js")) + [WEB_DIR / "sw.js", GAS_DIR / "Code.gs", GAS_DIR / "GmailRelay.gs"]
        self.assertEqual(len(targets), 9)
        for f in targets:
            # 移除正規表達式字面值中可能包含的單引號/括號干擾前先做已知常數替換檢查
            text = f.read_text(encoding="utf-8")
            # 將常見單行 `/.../` regex 替換為等長空白後檢查括號與樣板插值閉合
            cleaned = re.sub(r"(?<=[=(,:!])\s*/(?![/*])(?:\\.|[^/\r\n])+/[gimsuy]*", " null ", text)
            verify_js_balanced_delimiters(cleaned, f.name)

        # 負向驗證：確保檢查器真的會抓出漏寫閉合括號或樣板插值錯誤
        with self.assertRaises(SyntaxError):
            verify_js_balanced_delimiters("function broken() { const s = `hello ${x`; }", "bad.js")


if __name__ == "__main__":
    unittest.main(verbosity=2)
