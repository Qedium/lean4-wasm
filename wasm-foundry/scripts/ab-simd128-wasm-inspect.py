#!/usr/bin/env python3
"""Inspect lean-lsp.wasm (scalar vs simd128): sizes, code section, 0xfd SIMD distribution, and WAT snippets."""

from __future__ import annotations

import argparse
import gzip
import json
import re
import subprocess
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any


def read_uleb128(data: bytes, offset: int) -> tuple[int, int]:
    result = 0
    shift = 0
    while True:
        b = data[offset]
        offset += 1
        result |= (b & 0x7F) << shift
        if (b & 0x80) == 0:
            return result, offset
        shift += 7


def parse_wasm_sections(path: Path) -> dict[str, Any]:
    data = path.read_bytes()
    assert data[:4] == b"\x00asm", f"Not a wasm binary: {path}"
    offset = 8
    code_section_bytes = 0
    num_imported_funcs = 0
    num_defined_funcs = 0
    func_names: dict[int, str] = {}
    sections: dict[str, int] = {}

    while offset < len(data):
        sec_id = data[offset]
        offset += 1
        sec_len, offset = read_uleb128(data, offset)
        sec_end = offset + sec_len

        if sec_id == 2:  # Import section
            count, pos = read_uleb128(data, offset)
            for _ in range(count):
                mlen, pos = read_uleb128(data, pos)
                pos += mlen
                flen, pos = read_uleb128(data, pos)
                pos += flen
                kind = data[pos]
                pos += 1
                if kind == 0:  # func
                    num_imported_funcs += 1
                    _, pos = read_uleb128(data, pos)
                elif kind == 1:  # table
                    pos += 1
                    flags = data[pos]
                    pos += 1
                    _, pos = read_uleb128(data, pos)
                    if flags & 1:
                        _, pos = read_uleb128(data, pos)
                elif kind == 2:  # memory
                    flags = data[pos]
                    pos += 1
                    _, pos = read_uleb128(data, pos)
                    if flags & 1:
                        _, pos = read_uleb128(data, pos)
                elif kind == 3:  # global
                    pos += 2
                elif kind == 4:  # tag
                    pos += 1
                    _, pos = read_uleb128(data, pos)
            sections["import"] = sec_len
        elif sec_id == 3:  # Function section
            num_defined_funcs, _ = read_uleb128(data, offset)
            sections["function"] = sec_len
        elif sec_id == 10:  # Code section
            code_section_bytes = sec_len
            sections["code"] = sec_len
        elif sec_id == 0:  # Custom section
            nlen, pos = read_uleb128(data, offset)
            cname = data[pos : pos + nlen].decode("utf-8", errors="replace")
            pos += nlen
            if cname == "name":
                while pos < sec_end:
                    sub_id = data[pos]
                    pos += 1
                    sub_len, pos = read_uleb128(data, pos)
                    sub_end = pos + sub_len
                    if sub_id == 1:  # function names
                        ncount, npos = read_uleb128(data, pos)
                        for _ in range(ncount):
                            fidx, npos = read_uleb128(data, npos)
                            slen, npos = read_uleb128(data, npos)
                            fname = data[npos : npos + slen].decode("utf-8", errors="replace")
                            npos += slen
                            func_names[fidx] = fname
                    pos = sub_end

        offset = sec_end

    gz_bytes = len(gzip.compress(data, compresslevel=9))
    return {
        "raw_bytes": len(data),
        "gz_bytes": gz_bytes,
        "code_section_bytes": code_section_bytes,
        "num_imported_funcs": num_imported_funcs,
        "num_defined_funcs": num_defined_funcs,
        "func_names": func_names,
    }


def classify_function(name: str) -> str:
    n = name.lstrip("$")
    if any(k in n for k in ("__gmp", "mpn_", "mpz_", "mpq_", "gmp_")):
        return "GMP"
    if (
        n.startswith(("memcpy", "memset", "memmove", "memcmp", "strlen", "strchr", "strcmp", "strncmp", "memchr"))
        or n.startswith(("mi_", "_mi_", "emscripten_", "__wasi", "uv_", "dlmalloc", "dlfree", "malloc", "free", "calloc", "realloc"))
        or any(k in n for k in ("mimalloc", "musl", "__memcpy", "__memset", "pthread_"))
    ):
        return "Emscripten/libc/mimalloc"
    if n.startswith(("l_", "initialize_", "_init_", "lean_main")):
        return "Lean Generated (l_*)"
    if n.startswith(("lean_", "_ZN4lean", "_ZNK4lean", "_ZNSt")) or "lean::" in n:
        return "Lean C++ Runtime/Kernel"
    return "Other"


SIMD_OP_RE = re.compile(r"\b((?:v128|i8x16|i16x8|i32x4|i64x2|f32x4|f64x2)\.[a-z0-9_]+)\b")
FUNC_START_RE = re.compile(r"^\s*\(func\s+(\$[^\s()]+)")


def scan_wat_simd(wasm_path: Path, wasm_dis: str, meta: dict[str, Any]) -> dict[str, Any]:
    proc = subprocess.Popen(
        [wasm_dis, str(wasm_path)],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        bufsize=1 << 20,
    )
    assert proc.stdout is not None

    name_to_idx: dict[str, int] = {}
    for idx, nm in meta["func_names"].items():
        name_to_idx[nm] = idx
        name_to_idx["$" + nm] = idx

    total_simd = 0
    opcode_counts: Counter[str] = Counter()
    bucket_counts: Counter[str] = Counter()
    bucket_func_counts: Counter[str] = Counter()
    func_simd: Counter[str] = Counter()
    func_ops: dict[str, Counter[str]] = defaultdict(Counter)
    func_idx_map: dict[str, int] = {}

    cur_func: str | None = None
    cur_idx = meta["num_imported_funcs"] - 1

    for line in proc.stdout:
        m = FUNC_START_RE.match(line)
        if m:
            cur_func = m.group(1)
            cur_idx += 1
            clean = cur_func.lstrip("$")
            func_idx_map[clean] = name_to_idx.get(clean, cur_idx)
        if cur_func is not None:
            ops = SIMD_OP_RE.findall(line)
            if ops:
                clean = cur_func.lstrip("$")
                for op in ops:
                    total_simd += 1
                    opcode_counts[op] += 1
                    func_simd[clean] += 1
                    func_ops[clean][op] += 1

    _, stderr_out = proc.communicate()
    if proc.returncode != 0:
        raise RuntimeError(f"wasm-dis failed ({proc.returncode}): {stderr_out[:500]}")

    for fn, cnt in func_simd.items():
        bucket = classify_function(fn)
        bucket_counts[bucket] += cnt
        bucket_func_counts[bucket] += 1

    top_funcs = []
    for fn, cnt in func_simd.most_common(25):
        top_funcs.append(
            {
                "name": fn,
                "index": func_idx_map.get(fn),
                "bucket": classify_function(fn),
                "simd_ops": cnt,
                "top_opcodes": dict(func_ops[fn].most_common(8)),
            }
        )

    return {
        "total_simd_ops": total_simd,
        "funcs_with_simd": len(func_simd),
        "bucket_simd_ops": dict(bucket_counts),
        "bucket_func_counts": dict(bucket_func_counts),
        "top_opcodes": dict(opcode_counts.most_common(30)),
        "load_breakdown": {
            "v128.load": opcode_counts["v128.load"],
            "v128.store": opcode_counts["v128.store"],
            "v128.load32_zero": opcode_counts["v128.load32_zero"],
            "v128.load64_zero": opcode_counts["v128.load64_zero"],
            "v128.load64_splat": opcode_counts["v128.load64_splat"],
            "v128.load32_splat": opcode_counts["v128.load32_splat"],
            "v128.const": opcode_counts["v128.const"],
            "splat_total": sum(v for k, v in opcode_counts.items() if "splat" in k),
        },
        "top_funcs": top_funcs,
        "func_idx_map": func_idx_map,
    }


def extract_wat_functions(wasm_path: Path, wasm_dis: str, target_names: set[str]) -> dict[str, list[str]]:
    if not target_names:
        return {}
    proc = subprocess.Popen(
        [wasm_dis, str(wasm_path)],
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        text=True,
        bufsize=1 << 20,
    )
    assert proc.stdout is not None
    captured: dict[str, list[str]] = {}
    cur_name: str | None = None
    cur_lines: list[str] = []

    for line in proc.stdout:
        m = FUNC_START_RE.match(line)
        if m:
            if cur_name is not None:
                captured[cur_name] = cur_lines
                if len(captured) == len(target_names):
                    break
            nm = m.group(1).lstrip("$")
            if nm in target_names:
                cur_name = nm
                cur_lines = [line.rstrip("\n")]
            else:
                cur_name = None
                cur_lines = []
        elif cur_name is not None:
            if len(cur_lines) < 220:
                cur_lines.append(line.rstrip("\n"))

    if cur_name is not None and cur_name not in captured:
        captured[cur_name] = cur_lines
    proc.terminate()
    proc.wait()
    return captured


def pick_representative_targets(simd_scan: dict[str, Any], scalar_idx_map: dict[str, int]) -> list[dict[str, Any]]:
    chosen: list[dict[str, Any]] = []
    seen: set[str] = set()
    wanted_buckets = ["GMP", "Lean C++ Runtime/Kernel", "Emscripten/libc/mimalloc", "Lean Generated (l_*)"]
    for bucket in wanted_buckets:
        for f in simd_scan["top_funcs"]:
            if f["bucket"] == bucket and f["name"] not in seen and f["name"] in scalar_idx_map:
                chosen.append(
                    {
                        "name": f["name"],
                        "bucket": bucket,
                        "simd_ops": f["simd_ops"],
                        "scalar_index": scalar_idx_map[f["name"]],
                        "simd_index": f["index"],
                    }
                )
                seen.add(f["name"])
                break
    # Fill up to 4 if any bucket was empty
    for f in simd_scan["top_funcs"]:
        if len(chosen) >= 4:
            break
        if f["name"] not in seen and f["name"] in scalar_idx_map:
            chosen.append(
                {
                    "name": f["name"],
                    "bucket": f["bucket"],
                    "simd_ops": f["simd_ops"],
                    "scalar_index": scalar_idx_map[f["name"]],
                    "simd_index": f["index"],
                }
            )
            seen.add(f["name"])
    return chosen


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--scalar", required=True, type=Path)
    ap.add_argument("--simd", required=True, type=Path)
    ap.add_argument("--wasm-dis", required=True)
    ap.add_argument("--out-dir", required=True, type=Path)
    args = ap.parse_args()
    args.out_dir.mkdir(parents=True, exist_ok=True)

    scalar_meta = parse_wasm_sections(args.scalar)
    simd_meta = parse_wasm_sections(args.simd)
    scalar_scan = scan_wat_simd(args.scalar, args.wasm_dis, scalar_meta)
    simd_scan = scan_wat_simd(args.simd, args.wasm_dis, simd_meta)

    targets = pick_representative_targets(simd_scan, scalar_scan["func_idx_map"])
    target_names = {t["name"] for t in targets}
    scalar_wat = extract_wat_functions(args.scalar, args.wasm_dis, target_names)
    simd_wat = extract_wat_functions(args.simd, args.wasm_dis, target_names)

    result = {
        "scalar": {
            "raw_bytes": scalar_meta["raw_bytes"],
            "gz_bytes": scalar_meta["gz_bytes"],
            "code_section_bytes": scalar_meta["code_section_bytes"],
            "num_defined_funcs": scalar_meta["num_defined_funcs"],
            "total_simd_ops": scalar_scan["total_simd_ops"],
            "funcs_with_simd": scalar_scan["funcs_with_simd"],
            "bucket_simd_ops": scalar_scan["bucket_simd_ops"],
        },
        "simd128": {
            "raw_bytes": simd_meta["raw_bytes"],
            "gz_bytes": simd_meta["gz_bytes"],
            "code_section_bytes": simd_meta["code_section_bytes"],
            "num_defined_funcs": simd_meta["num_defined_funcs"],
            "total_simd_ops": simd_scan["total_simd_ops"],
            "funcs_with_simd": simd_scan["funcs_with_simd"],
            "bucket_simd_ops": simd_scan["bucket_simd_ops"],
            "bucket_func_counts": simd_scan["bucket_func_counts"],
            "load_breakdown": simd_scan["load_breakdown"],
            "top_opcodes": simd_scan["top_opcodes"],
            "top_funcs": simd_scan["top_funcs"],
        },
        "representative_targets": targets,
    }
    (args.out_dir / "wasm-inspect.json").write_text(json.dumps(result, indent=2), encoding="utf-8")

    wat_lines = []
    for t in targets:
        nm = t["name"]
        wat_lines.append(f"=== TARGET: {nm} ({t['bucket']}, simd_ops={t['simd_ops']}, idx A={t['scalar_index']} B={t['simd_index']}) ===")
        wat_lines.append("--- SCALAR WAT (first 80 lines) ---")
        wat_lines.extend(scalar_wat.get(nm, ["<not found>"])[:80])
        wat_lines.append("--- SIMD128 WAT (first 120 lines) ---")
        wat_lines.extend(simd_wat.get(nm, ["<not found>"])[:120])
        wat_lines.append("")
    (args.out_dir / "wat-samples.txt").write_text("\n".join(wat_lines), encoding="utf-8")
    print(f"Wasm inspect complete: scalar={scalar_meta['raw_bytes']}B (0xfd={scalar_scan['total_simd_ops']}), simd128={simd_meta['raw_bytes']}B (0xfd={simd_scan['total_simd_ops']})")


if __name__ == "__main__":
    main()
