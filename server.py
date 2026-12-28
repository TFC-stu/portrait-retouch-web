# -*- coding: utf-8 -*-
"""人像批量修图 Web 服务（传统算法实时美颜版）
启动:  python server.py        (默认 0.0.0.0:8086)
依赖:  仅 Python 标准库，无需安装任何第三方包
说明:  人脸/人体关键点识别在浏览器端完成(MediaPipe, 每张图仅识别一次)，
       所有美颜调整由浏览器 WebGL 实时渲染，服务端只负责文件传输与存储。
"""
import base64
import json
import re
import shutil
import socket
import uuid
import zlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlparse

ROOT = Path(__file__).resolve().parent
WEB_DIR = ROOT / "static"
DATA_DIR = ROOT / ".data"
PRESETS = DATA_DIR / "presets"
PRESETS.mkdir(parents=True, exist_ok=True)


def _storage_dir(name):
    """上传/输出存储目录：优先 R:\\myxiuxiu（方便整理），R 盘不可达时用系统临时目录"""
    try:
        base = Path(r"R:\myxiuxiu")
        base.mkdir(parents=True, exist_ok=True)
        d = base / name
        d.mkdir(exist_ok=True)
        # 写入探测，防止只读或未就绪的盘
        probe = d / ".probe"
        probe.write_bytes(b"")
        probe.unlink()
        return d
    except OSError:
        import tempfile
        d = Path(tempfile.gettempdir()) / "myxiuxiu" / name
        d.mkdir(parents=True, exist_ok=True)
        return d


UPLOADS = _storage_dir("uploads")
OUTPUT = _storage_dir("output")


def _migrate_old_storage():
    """旧版本数据迁移：.data/uploads → 新存储目录；ROOT/output → 新输出目录"""
    old_up = DATA_DIR / "uploads"
    if old_up.is_dir():
        for f in old_up.iterdir():
            if f.is_file():
                dst = UPLOADS / f.name
                if not dst.exists():
                    try:
                        shutil.move(str(f), str(dst))
                    except OSError:
                        pass
        try:
            old_up.rmdir()
        except OSError:
            pass
    old_out = ROOT / "output"
    if old_out.is_dir():
        for f in old_out.iterdir():
            if f.is_file():
                dst = OUTPUT / f.name
                if not dst.exists():
                    try:
                        shutil.move(str(f), str(dst))
                    except OSError:
                        pass
        try:
            old_out.rmdir()
        except OSError:
            pass


_migrate_old_storage()

UPLOAD_LIST_FILE = DATA_DIR / "uploads.json"
PORT = 8086

MIME = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".bmp": "image/bmp",
    ".gif": "image/gif",
    ".svg": "image/svg+xml",
    ".wasm": "application/wasm",
    ".task": "application/octet-stream",
    ".bin": "application/octet-stream",
    ".ico": "image/x-icon",
}


def load_uploads():
    try:
        return json.loads(UPLOAD_LIST_FILE.read_text("utf-8"))
    except Exception:
        return []


def save_uploads(lst):
    UPLOAD_LIST_FILE.write_text(json.dumps(lst, ensure_ascii=False, indent=1), "utf-8")


IMAGES = load_uploads()
IMAGE_BY_ID = {im["id"]: im for im in IMAGES}


def prune_images():
    """清理记录中对应文件已被删除（或记录不完整）的僵尸条目，返回清理数量。
    图片文件常被用户在外部整理/删除，而列表记录还留着，会导致底部缩略图打不开。"""
    try:
        kept = [im for im in IMAGES if im.get("file") and (UPLOADS / im["file"]).is_file()]
    except OSError:
        return 0
    removed = len(IMAGES) - len(kept)
    if removed:
        IMAGES[:] = kept
        IMAGE_BY_ID.clear()
        IMAGE_BY_ID.update({im["id"]: im for im in IMAGES})
        try:
            save_uploads(IMAGES)
        except OSError:
            pass
        print(f"  已清理 {removed} 条失效的图片记录")
    return removed


prune_images()


def lan_ips():
    ips = set()
    try:
        hostname = socket.gethostname()
        for info in socket.getaddrinfo(hostname, None, socket.AF_INET):
            ip = info[4][0]
            if not ip.startswith("127."):
                ips.add(ip)
    except OSError:
        pass
    if not ips:
        try:
            s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            s.connect(("8.8.8.8", 80))
            ips.add(s.getsockname()[0])
            s.close()
        except OSError:
            pass
    return sorted(ips)


def safe_name(name, default="image"):
    name = re.sub(r'[\\/:*?"<>|\r\n\t]', "_", name or "").strip()
    return name[:120] or default


# ---------------------------------------------------------------- EXIF 保留
def _find_exif_app1(data):
    """在 JPEG 中定位 APP1(Exif) 段，返回 (start, end) 字节区间；找不到返回 None"""
    if len(data) < 4 or data[0] != 0xFF or data[1] != 0xD8:
        return None
    i = 2
    while i + 4 <= len(data):
        if data[i] != 0xFF:
            return None
        marker = data[i + 1]
        if marker in (0xD8, 0x01) or 0xD0 <= marker <= 0xD7:
            i += 2
            continue
        if marker == 0xD9:                       # EOI
            return None
        seglen = int.from_bytes(data[i + 2:i + 4], "big")
        if seglen < 2 or i + 2 + seglen > len(data):
            return None
        if marker == 0xE1 and data[i + 4:i + 10] == b"Exif\x00\x00":
            return (i, i + 2 + seglen)
        if marker == 0xDA:                       # SOS：其后是熵编码数据，不会再有前置 APP1
            return None
        i += 2 + seglen
    return None


def _exif_force_orientation1(seg):
    """把 EXIF 里 IFD0/IFD1 的 Orientation(0x0112) 改成 1(正向)。

    输出图的像素是浏览器按显示方向转正后再渲染的；若保留原图的方向标记，
    查看器会再转一次，图片就歪了。其余元数据(机型/镜头/光圈快门/时间等)原样保留。
    """
    if len(seg) < 20 or seg[0:2] != b"\xFF\xE1" or seg[4:10] != b"Exif\x00\x00":
        return bytes(seg)
    s = bytearray(seg)
    t = 10                                          # TIFF 基址
    bo = bytes(s[t:t + 2])
    endian = "little" if bo == b"II" else ("big" if bo == b"MM" else None)
    if not endian:
        return bytes(s)

    def fix_ifd(base):
        """把一个 IFD 里的方向标记改为 1，返回 NextIFD 偏移所在位置"""
        try:
            n = int.from_bytes(s[base:base + 2], endian)
            if n > 512:                             # 明显异常，放弃
                return None
            for k in range(n):
                e = base + 2 + k * 12
                if int.from_bytes(s[e:e + 2], endian) == 0x0112:
                    s[e + 8:e + 10] = (1).to_bytes(2, endian)
            return base + 2 + n * 12
        except (IndexError, ValueError):
            return None

    try:
        ifd0 = t + int.from_bytes(s[t + 4:t + 8], endian)
        nxt = fix_ifd(ifd0)
        if nxt is not None and nxt + 4 <= len(s):   # 缩略图 IFD1 一并处理
            ifd1 = int.from_bytes(s[nxt:nxt + 4], endian)
            if ifd1:
                fix_ifd(t + ifd1)
    except (IndexError, ValueError):
        pass
    return bytes(s)


def _copy_exif_into(raw, ext, src_id):
    """把原图的 EXIF 元数据写进输出图片字节流；失败时原样返回。

    JPEG → 在 SOI 后插入 APP1/Exif 段；PNG → 在 IHDR 后插入 eXIf 块；其余格式跳过。
    """
    im = IMAGE_BY_ID.get(src_id)
    if not im:
        return raw
    try:
        src = (UPLOADS / im["file"]).read_bytes()
    except OSError:
        return raw
    span = _find_exif_app1(src)
    if not span:
        return raw
    exif = _exif_force_orientation1(src[span[0]:span[1]])
    try:
        if ext in (".jpg", ".jpeg"):
            if raw[:2] != b"\xFF\xD8" or exif[:2] != b"\xFF\xE1":
                return raw
            return raw[:2] + exif + raw[2:]
        if ext == ".png":
            tiff = exif[10:]                        # 去掉 FF E1 + 长度 + "Exif\0\0"
            if raw[:8] != b"\x89PNG\r\n\x1a\n" or raw[12:16] != b"IHDR" or len(tiff) < 8:
                return raw
            body = b"eXIf" + tiff
            chunk = len(tiff).to_bytes(4, "big") + body + zlib.crc32(body).to_bytes(4, "big")
            return raw[:33] + chunk + raw[33:]      # 8(签名) + 25(IHDR块)
    except Exception:
        return raw
    return raw                                      # .webp 等暂不处理


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "PortraitLab/1.0"

    # ------------------------------------------------------------- 基础
    def log_message(self, fmt, *args):
        pass

    def handle(self):
        # 浏览器中断连接（刷新/关闭）时静默，避免刷屏
        try:
            super().handle()
        except (ConnectionResetError, BrokenPipeError, TimeoutError):
            pass

    def _send(self, code, body, ctype="application/json; charset=utf-8", headers=None):
        if isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Cache-Control", "no-store")
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _json(self, obj, code=200):
        self._send(code, json.dumps(obj, ensure_ascii=False))

    def _file(self, path: Path):
        try:
            data = path.read_bytes()
        except OSError:
            self._send(404, '{"error":"not found"}')
            return
        ctype = MIME.get(path.suffix.lower(), "application/octet-stream")
        ext = path.suffix.lower()
        if ext in (".html", ".js", ".mjs", ".css"):
            cache = "no-store"      # 代码文件永不缓存，保证改动即时生效
        else:
            cache = "no-cache"      # 模型等大文件可缓存但需校验
        self._send(200, data, ctype, {"Cache-Control": cache})

    # ------------------------------------------------------------- 路由
    def do_GET(self):
        url = urlparse(self.path)
        path = unquote(url.path)
        if path in ("/", "/index.html"):
            self._file(WEB_DIR / "index.html")
        elif path.startswith("/static/"):
            f = (WEB_DIR / path[len("/static/"):]).resolve()
            if str(f).startswith(str(WEB_DIR.resolve())) and f.is_file():
                self._file(f)
            else:
                self._send(404, '{"error":"not found"}')
        elif path.startswith("/img/"):
            fid = Path(path[len("/img/"):]).stem
            im = IMAGE_BY_ID.get(fid)
            if im and (UPLOADS / im["file"]).is_file():
                self._file(UPLOADS / im["file"])
            else:
                self._send(404, '{"error":"not found"}')
        elif path == "/api/images":
            prune_images()   # 运行期间文件被外部删除时，返回前再清一次
            self._json({"images": IMAGES, "lan": lan_ips(), "port": PORT,
                        "storage": {"uploads": str(UPLOADS), "output": str(OUTPUT)}})
        elif path == "/api/presets":
            items = []
            for f in sorted(PRESETS.glob("*.json")):
                try:
                    meta = json.loads(f.read_text("utf-8"))
                    items.append({"name": f.stem, "time": f.stat().st_mtime,
                                  "faces": meta.get("faceCount", 1)})
                except Exception:
                    pass
            self._json({"presets": items})
        elif path.startswith("/api/preset/"):
            name = safe_name(path[len("/api/preset/"):])
            f = PRESETS / (name + ".json")
            if f.is_file():
                self._send(200, f.read_bytes())
            else:
                self._send(404, '{"error":"not found"}')
        else:
            self._send(404, '{"error":"not found"}')

    def do_DELETE(self):
        url = urlparse(self.path)
        path = unquote(url.path)
        if path.startswith("/api/preset/"):
            name = safe_name(path[len("/api/preset/"):])
            f = PRESETS / (name + ".json")
            if f.is_file():
                f.unlink()
                self._json({"ok": True})
            else:
                self._json({"ok": False, "error": "not found"}, 404)
        else:
            self._json({"error": "bad request"}, 400)

    def do_POST(self):
        url = urlparse(self.path)
        path = unquote(url.path)
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else b""

        if path == "/api/upload":
            self._handle_upload(body)
        elif path == "/api/save":
            self._handle_save(body)
        elif path == "/api/preset/save":
            try:
                obj = json.loads(body.decode("utf-8"))
                name = safe_name(obj.get("name") or "", "preset")
                (PRESETS / (name + ".json")).write_text(
                    json.dumps(obj.get("data", {}), ensure_ascii=False), "utf-8")
                self._json({"ok": True, "name": name})
            except Exception as e:
                self._json({"error": str(e)}, 400)
        elif path == "/api/remove":
            # 删除单条图片记录（图片文件可能已被外部删除，仅需清掉记录）
            try:
                obj = json.loads(body.decode("utf-8"))
            except Exception:
                obj = {}
            fid = str(obj.get("id") or "")
            im = IMAGE_BY_ID.pop(fid, None)
            if im is None:
                self._json({"ok": False, "error": "not found"}, 404)
                return
            if im in IMAGES:
                IMAGES.remove(im)
            try:
                (UPLOADS / im["file"]).unlink()
            except OSError:
                pass
            save_uploads(IMAGES)
            self._json({"ok": True})
        elif path == "/api/clear":
            removed = 0
            for im in IMAGES:
                try:
                    (UPLOADS / im["file"]).unlink()
                    removed += 1
                except OSError:
                    pass
            IMAGES.clear()
            IMAGE_BY_ID.clear()
            save_uploads([])
            self._json({"ok": True, "removed": removed})
        else:
            self._json({"error": "bad request"}, 404)

    # ------------------------------------------------------------- 业务
    def _handle_upload(self, body):
        ctype = self.headers.get("Content-Type", "")
        files = []
        if "multipart/form-data" in ctype:
            files = parse_multipart(body, ctype)
        else:
            files = [("raw.bin", body)]
        added = []
        for orig_name, data in files:
            if not data:
                continue
            ext = Path(orig_name).suffix.lower()
            if ext not in MIME or ext not in (".jpg", ".jpeg", ".png", ".webp", ".bmp", ".gif"):
                ext = ".jpg"
            fid = uuid.uuid4().hex[:12]
            fname = fid + ext
            (UPLOADS / fname).write_bytes(data)
            display = safe_name(Path(orig_name).stem) or fid
            im = {"id": fid, "name": display, "file": fname, "size": len(data)}
            IMAGES.append(im)
            IMAGE_BY_ID[fid] = im
            added.append(im)
        save_uploads(IMAGES)
        self._json({"ok": True, "added": added, "images": IMAGES})

    def _handle_save(self, body):
        try:
            obj = json.loads(body.decode("utf-8"))
            name = safe_name(obj.get("name") or "", "edited")
            ext = obj.get("ext", ".jpg").lower()
            if ext not in (".jpg", ".png", ".webp"):
                ext = ".jpg"
            dataurl = obj.get("data", "")
            m = re.match(r"^data:image/\w+;base64,(.+)$", dataurl, re.S)
            if not m:
                self._json({"error": "bad data url"}, 400)
                return
            raw = base64.b64decode(m.group(1))
            # 带上原图 id 时，把原图 EXIF 元数据写进输出（方向标记已归一为 1）
            src_id = obj.get("src") or ""
            if src_id and ext in (".jpg", ".jpeg", ".png"):
                raw = _copy_exif_into(raw, ext, src_id)
            final = name + ext
            i = 1
            while (OUTPUT / final).exists():
                final = f"{name}_{i}{ext}"
                i += 1
            (OUTPUT / final).write_bytes(raw)
            self._json({"ok": True, "path": str(OUTPUT / final), "name": final})
        except Exception as e:
            self._json({"error": str(e)}, 400)


def parse_multipart(body, ctype):
    """极简 multipart 解析，返回 [(filename, bytes), ...]"""
    m = re.search(r'boundary="?([^";]+)"?', ctype)
    if not m:
        return []
    boundary = ("--" + m.group(1)).encode()
    parts = body.split(boundary)
    files = []
    for part in parts:
        if part in (b"", b"--", b"--\r\n") or part == b"\r\n":
            continue
        seg = part
        if seg.startswith(b"\r\n"):
            seg = seg[2:]
        if seg.endswith(b"\r\n"):
            seg = seg[:-2]
        if seg == b"--":
            continue
        head, _, content = seg.partition(b"\r\n\r\n")
        if not _:
            continue
        hm = re.search(rb'filename="([^"]*)"', head)
        fname = b""
        if hm:
            try:
                fname = hm.group(1).decode("utf-8")
            except UnicodeDecodeError:
                fname = hm.group(1).decode("gbk", "replace")
        files.append((fname or "image", content))
    return files


def main():
    srv = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    print(f"人像修图服务已启动: http://0.0.0.0:{PORT}")
    for ip in lan_ips():
        print(f"  局域网访问: http://{ip}:{PORT}")
    print(f"  本机访问:   http://127.0.0.1:{PORT}")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("已停止")


if __name__ == "__main__":
    main()
