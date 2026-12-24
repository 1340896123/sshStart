"""Exercise the exact remote script in an isolated Python process."""
import bz2
import gzip
import io
import lzma
from pathlib import Path
import stat
import subprocess
import sys
import tarfile
import tempfile
import unittest
import zipfile

SCRIPT = Path(__file__).resolve().parents[1] / "src-tauri/src/extract_archive.py"


class ArchiveTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.output = self.root / "结果 ' (2)"

    def run_script(self, archive, success=True):
        result = subprocess.run([sys.executable, "-I", SCRIPT, archive, self.output], capture_output=True)
        self.assertEqual(result.returncode == 0, success, result.stderr.decode())
        self.assertTrue(archive.is_file())

    def test_zip_and_collision(self):
        archive = self.root / "data.ZIP"
        with zipfile.ZipFile(archive, "w") as package:
            package.writestr("empty/", "")
            package.writestr("中文/.hidden", "file")
        self.run_script(archive)
        self.assertTrue((self.output / "empty").is_dir())
        note = self.output / "中文/.hidden"
        self.assertEqual(note.read_text(), "file")
        note.write_text("newer")
        self.run_script(archive, False)
        self.assertEqual(note.read_text(), "newer")

    def test_tar_variants(self):
        for suffix, codec in [("tar", ""), ("TGZ", "gz"), ("tar.bz2", "bz2"), ("tar.xz", "xz")]:
            with self.subTest(suffix=suffix):
                archive = self.root / ("release." + suffix)
                self.output = self.root / suffix
                with tarfile.open(archive, "w:" + codec) as package:
                    entry = tarfile.TarInfo("./bin/setup")
                    entry.mode, entry.size = 0o4755, 4
                    package.addfile(entry, io.BytesIO(b"test"))
                self.run_script(archive)
                file = self.output / "bin/setup"
                self.assertEqual(file.read_bytes(), b"test")
                self.assertTrue(file.stat().st_mode & stat.S_IXUSR)
                self.assertFalse(file.stat().st_mode & stat.S_ISUID)

    def test_single_streams(self):
        for suffix, codec in [("gz", gzip), ("bz2", bz2), ("xz", lzma)]:
            with self.subTest(suffix=suffix):
                archive = self.root / ("log.txt." + suffix)
                self.output = self.root / suffix
                archive.write_bytes(codec.compress(b"content"))
                self.run_script(archive)
                self.assertEqual((self.output / "log.txt").read_bytes(), b"content")

    def test_rejects_unsafe_members_and_cleans_partial_output(self):
        archive = self.root / "broken.zip"
        for bad in ("../outside", "C:/outside", str(self.root / "outside"), r"..\outside"):
            with self.subTest(bad=bad):
                with zipfile.ZipFile(archive, "w") as package:
                    package.writestr("valid", "content")
                    package.writestr(bad, "bad")
                self.run_script(archive, False)
                self.assertFalse(self.output.exists())
                self.assertFalse((self.root / "outside").exists())
        archive.write_bytes(b"not a zip")
        self.run_script(archive, False)
        self.assertFalse(self.output.exists())

    def test_rejects_zip_and_tar_links(self):
        archive = self.root / "link.zip"
        with zipfile.ZipFile(archive, "w") as package:
            link = zipfile.ZipInfo("link")
            link.external_attr = (stat.S_IFLNK | 0o777) << 16
            package.writestr(link, "../outside")
        self.run_script(archive, False)
        self.assertFalse(self.output.exists())
        archive = self.root / "link.tar"
        for kind in (tarfile.SYMTYPE, tarfile.LNKTYPE, tarfile.FIFOTYPE):
            with self.subTest(kind=kind):
                with tarfile.open(archive, "w") as package:
                    link = tarfile.TarInfo("link")
                    link.type, link.linkname = kind, "../outside"
                    package.addfile(link)
                self.run_script(archive, False)
                self.assertFalse(self.output.exists())


if __name__ == "__main__":
    unittest.main()
