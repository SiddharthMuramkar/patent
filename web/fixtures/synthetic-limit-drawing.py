"""Write a deterministic, fictional ~1.92 MB PNG to stdout. No network."""

import random
import struct
import sys
import zlib


def chunk(kind: bytes, data: bytes) -> bytes:
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))


rng = random.Random(17)
image = b"".join(b"\0" + rng.randbytes(800 * 3) for _ in range(800))
sys.stdout.buffer.write(
    bytes.fromhex("89504e470d0a1a0a")
    + chunk(b"IHDR", struct.pack(">IIBBBBB", 800, 800, 8, 2, 0, 0, 0))
    + chunk(b"IDAT", zlib.compress(image))
    + chunk(b"IEND", b"")
)
