"""Independent Chromium UI regression. Run with CHROMIUM=/path/to/chromium python tests/browser-v103.py.
Requires Python playwright and pillow. Tests use synthetic non-private input only."""
import base64,io,json,os,pathlib,socket,subprocess,sys,time
from playwright.sync_api import sync_playwright
from PIL import Image
root=pathlib.Path(__file__).resolve().parents[1]
with socket.socket() as s:s.bind(("127.0.0.1",0));port=s.getsockname()[1]
server=subprocess.Popen([sys.executable,"-m","http.server",str(port),"--bind","127.0.0.1"],cwd=root,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
try:
 time.sleep(.7)
 with sync_playwright() as p:
  b=p.chromium.launch(executable_path=os.getenv("CHROMIUM","/tmp/chromium"),args=["--no-sandbox"])
  c=b.new_context(permissions=["clipboard-read","clipboard-write"],accept_downloads=True)
  page=c.new_page();url=f"http://127.0.0.1:{port}/";page.goto(url+"index.html?sw-test=1")
  page.set_default_timeout(10000);errors=[];page.on("pageerror",lambda e:errors.append(str(e)))
  # Ensure distinct project cache survives a Checkmate activation.
  c2=b.new_context();sw=c2.new_page();sw.goto(url+"manifest.webmanifest")
  sw.evaluate("async()=>{await caches.open('unrelated-project-cache');await caches.open('checkmate-shell-v1.0.2');await caches.open('checkmate-shell-v1.0.3');}")
  sw.goto(url);sw.wait_for_function("()=>navigator.serviceWorker.controller!==null",timeout=25000)
  keys=sw.evaluate("caches.keys()")
  assert "unrelated-project-cache" in keys and "checkmate-shell-v1.0.2" not in keys and "checkmate-shell-v1.0.3" not in keys and "checkmate-shell-v1.0.3-r2" in keys,keys
  c2.set_offline(True);sw.reload();sw.locator("#notice-textarea").fill("离线通知\n申请表1份，PDF格式。");sw.locator("#btn-extract-rules").click();assert sw.locator(".rule-item").count()==1
  c2.close();print("PASS unrelated SW cache preserved, old app cache removed, offline extract",flush=True)
  def setup(txt):
   page.locator("#btn-clear-all").click()
   if not page.locator("#notice-textarea").is_visible():page.locator('[data-tab="check"]').click()
   page.locator("#notice-textarea").fill(txt);page.locator("#btn-extract-rules").click()
  for text,expected in [("活动照片2张，JPG格式。","恰好 2 份/张"),("活动照片至少2张，JPG格式。","至少 2 份/张"),("活动照片8–16张，JPG格式。","8–16 份/张"),("活动照片最多2张，JPG格式。","1–2 份/张")]:
   setup("测试通知\n"+text)
   count=page.locator(".rule-item").filter(has_text="活动照片").locator(".spec-tag").filter(has_text="数量：").inner_text()
   assert expected in count,(text,count)
  print("PASS exact/range/minimum/maximum count labels match enforced constraints",flush=True)
  setup("2027年测试通知\n活动照片2张，JPG格式。\n须本人签字。")
  page.locator(".rule-item").filter(has_text="签字与盖章核验").locator('[data-action="edit-rule"]').click()
  page.locator("#ed-human-reason").fill("核对纸质原件，请联系 13800138000");page.locator("#btn-save-rule").click()
  page.locator('[data-tab="share"]').click();page.locator("#btn-generate-share").click()
  assert "13800138000" in page.locator("#share-plaintext-preview").inner_text()
  assert "人工核实" in page.locator("#share-pii-warning").inner_text()
  assert page.locator("#btn-copy-url").is_disabled()
  page.locator("#share-ack").check();page.locator("#btn-copy-url").click()
  copied=page.evaluate("navigator.clipboard.readText()");decoded=json.loads(base64.urlsafe_b64decode(copied.split("#check=")[1]+"===="))
  assert any(r.get("hr")=="核对纸质原件，请联系 13800138000" for r in decoded["r"])
  page.locator("#btn-preview-shared").click()
  assert "13800138000" in page.locator("#rule-list").inner_text()
  page.locator("#btn-exit-shared").click();page.locator('[data-tab="check"]').click()
  page.locator("#notice-textarea").fill("更新通知\n申请表1份");page.locator('[data-tab="share"]').click()
  assert not page.locator("#btn-copy-url").is_visible() and page.locator("#share-plaintext-preview").text_content()==""
  page.locator("#btn-generate-share").click();assert not page.locator("#btn-copy-url").is_visible()
  print("PASS exact payload preview/PII acknowledgment/manual reason/share stale invalidation",flush=True)
  setup("通知\n截止时间：2027年2月30日 18:00\n申请表1份，PDF格式。")
  assert page.locator("#btn-export-ics").is_disabled()
  assert "非法日期" in page.locator("#rules-warning").inner_text()
  assert page.locator('[data-action="confirm-deadline"]').count()==0
  page.locator("#btn-add-deadline").click();page.locator("[data-deadline-date]").fill("2027-02-28");page.locator("[data-deadline-time]").fill("18:00");page.locator('[data-action="confirm-deadline"]').click()
  assert page.locator("#btn-export-ics").is_enabled()
  with page.expect_download() as download:page.locator("#btn-export-ics").click()
  text=pathlib.Path(download.value.path()).read_text();assert "DTSTART:20270228T180000" in text and "20270230" not in text
  print("PASS impossible dates rejected, validated manual date actual ICS download",flush=True)
  setup("通知\n活动照片2张，JPG格式，横版。\n活动照片1张，PNG格式，竖版。")
  jpg=io.BytesIO();Image.new("RGB",(1600,900)).save(jpg,"JPEG")
  page.locator("#materials-file-input").set_input_files([{"name":"活动照片1.jpg","mimeType":"image/jpeg","buffer":jpg.getvalue()},{"name":"活动照片2.jpg","mimeType":"image/jpeg","buffer":jpg.getvalue()}])
  page.locator(".check-item").filter(has_text="活动照片1.jpg").wait_for()
  assert "冲突" in page.locator("#check-list").inner_text()
  assert "未通过" in page.locator("#overall-verdict-banner").inner_text()
  page.locator('[data-action="edit-rule"]').first.click();assert page.locator("#ed-resolve-conflict-row").is_visible();page.locator("#btn-save-rule").click()
  assert "冲突" in page.locator("#check-list").inner_text()
  print("PASS contradictory constraints remain blocked after no-op editor save",flush=True)
  setup("通知\n申请表1份，PDF格式。")
  page.locator("#materials-file-input").set_input_files({"name":"申请表.pdf","mimeType":"application/pdf","buffer":b"abc"})
  page.locator(".check-item").filter(has_text="申请表.pdf").wait_for()
  assert "文件头" in page.locator("#check-list").inner_text() and "未通过" in page.locator("#overall-verdict-banner").inner_text()
  print("PASS fake 3-byte PDF is rejected",flush=True)
  page.locator("#btn-clear-all").click();page.locator('[data-tab="check"]').click()
  page.locator("#notice-file-input").set_input_files(str(root/"tests/fixtures/pdfs/chromium_many.pdf"))
  page.locator(".rule-item").filter(has_text="PDF 原文与检查清单完整性核实").wait_for()
  assert page.locator("#btn-export-ics").is_disabled()
  assert page.locator('[data-action="confirm-deadline"]').count()>=1
  assert page.locator(".rule-item").filter(has_text="PDF 原文与检查清单完整性核实").locator('[data-action="del-rule"]').count()==0
  print("PASS PDF import requires full-document review and deadline confirmation",flush=True)
  assert not errors,errors
  b.close()
finally:server.terminate();server.wait()
