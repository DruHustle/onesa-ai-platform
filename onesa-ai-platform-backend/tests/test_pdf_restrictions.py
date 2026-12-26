"""Exercise the actual Linux worker restrictions in a disposable subprocess."""

import subprocess
import sys
import zlib
from io import BytesIO
from pathlib import Path

import pytest
from fastapi import HTTPException
from pypdf import PdfWriter
from pypdf.generic import (
    ArrayObject,
    DictionaryObject,
    NameObject,
    NumberObject,
    StreamObject,
    TextStringObject,
)

from app.knowledge import extract

CHARACTER_MAP = b"begincmap 1 begincodespacerange <0000> <FFFF> endcodespacerange\n%s\nendcmap"


def compressed(data: bytes) -> StreamObject:
    stream = StreamObject()
    stream._data = zlib.compress(data)
    stream[NameObject("/Filter")] = NameObject("/FlateDecode")
    return stream


def mapped_pdf(character_map: bytes) -> bytes:
    """One page with an inline image and text that needs its embedded character map."""
    writer = PdfWriter()
    page = writer.add_blank_page(width=200, height=200)
    descendant = DictionaryObject(
        {
            NameObject("/Type"): NameObject("/Font"),
            NameObject("/Subtype"): NameObject("/CIDFontType2"),
            NameObject("/BaseFont"): NameObject("/Synthetic"),
            NameObject("/CIDSystemInfo"): DictionaryObject(
                {
                    NameObject("/Registry"): TextStringObject("Adobe"),
                    NameObject("/Ordering"): TextStringObject("Identity"),
                    NameObject("/Supplement"): NumberObject(0),
                }
            ),
        }
    )
    font = DictionaryObject(
        {
            NameObject("/Type"): NameObject("/Font"),
            NameObject("/Subtype"): NameObject("/Type0"),
            NameObject("/BaseFont"): NameObject("/Synthetic"),
            NameObject("/Encoding"): NameObject("/Identity-H"),
            NameObject("/DescendantFonts"): ArrayObject([writer._add_object(descendant)]),
            NameObject("/ToUnicode"): writer._add_object(compressed(character_map)),
        }
    )
    page[NameObject("/Resources")] = DictionaryObject(
        {NameObject("/Font"): DictionaryObject({NameObject("/F1"): writer._add_object(font)})}
    )
    page[NameObject("/Contents")] = writer._add_object(
        compressed(
            b"BI /W 1 /H 1 /BPC 8 /CS /G ID \x00 EI\nBT /F1 12 Tf 10 100 Td <000100020003> Tj ET"
        )
    )
    output = BytesIO()
    writer.write(output)
    return output.getvalue()


ORDINARY_MAP = CHARACTER_MAP % (
    b"3 beginbfchar <0001> <00DC> <0002> <006200650072> <0003> <20AC> endbfchar"
)


def test_pdf_worker_loads_the_whole_parser_before_restrictions() -> None:
    # Only Linux denies later file opens, so assert the cause on every platform.
    worker = Path(__file__).resolve().parents[1] / "app/pdf_worker.py"
    probe = """
import importlib.util, io, sys
spec = importlib.util.spec_from_file_location("worker", WORKER)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
module.preload()
from pypdf import PdfReader
before = set(sys.modules)
reader = PdfReader(io.BytesIO(sys.stdin.buffer.read()), strict=True)
assert reader.pages[0].extract_text() == "\\u00dcber\\u20ac"
assert not set(sys.modules) - before, sorted(set(sys.modules) - before)
""".replace("WORKER", repr(str(worker)))
    result = subprocess.run(
        [sys.executable, "-I", "-c", probe],
        input=mapped_pdf(ORDINARY_MAP),
        capture_output=True,
        timeout=10,
    )
    assert result.returncode == 0, result.stderr.decode()


def test_compressed_text_and_inline_images_survive_the_restrictions() -> None:
    assert extract(mapped_pdf(ORDINARY_MAP), "owned.pdf", "application/pdf") == "Über€"


def test_oversized_character_map_is_rejected() -> None:
    # CVE-2026-150312: a small compressed map that expands into excessive parser work.
    hostile = mapped_pdf(CHARACTER_MAP % (b"1 beginbfchar " + b"\n" * 60_000_000 + b"endbfchar"))
    assert len(hostile) < 100_000
    with pytest.raises(HTTPException) as error:
        extract(hostile, "owned.pdf", "application/pdf")
    assert error.value.status_code == 422


@pytest.mark.skipif(sys.platform != "linux", reason="Linux seccomp deployment only")
def test_pdf_worker_denies_files_network_and_execution() -> None:
    source = Path(__file__).resolve().parents[1] / "app/pdf_restrictions.py"
    probe = """
import importlib.util, socket, os, errno
spec = importlib.util.spec_from_file_location("restrictions", SOURCE)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
module.restrict()
attempts = (
    lambda: open("/etc/passwd"), lambda: socket.socket(),
    lambda: os.fork(), lambda: os.execv("/bin/true", ["true"])
)
for attempt in attempts:
    try:
        attempt()
    except OSError as error:
        assert error.errno == errno.EPERM
    else:
        raise AssertionError("Restricted operation unexpectedly allowed")
print("files, sockets, fork and exec denied")
""".replace("SOURCE", repr(str(source)))
    result = subprocess.run(
        [sys.executable, "-I", "-c", probe], capture_output=True, text=True, timeout=10
    )
    assert result.returncode == 0, result.stderr
    assert "files, sockets, fork and exec denied" in result.stdout
