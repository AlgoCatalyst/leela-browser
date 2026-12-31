# SPDX-License-Identifier: GPL-3.0-or-later
"""Say how a network of the Leela Chess Zero project becomes files for the browser.

    python -I tools/make_recipe.py <name> <official .pb.gz> <f16 .onnx> <f32 .onnx> <address>

Both .onnx files come from lc0's own converter, `lc0 leela2onnx --onnx-data-type=f16` and `=f32`.
Every weight in them is looked up in the official file, bit for bit. So networks/ only needs the two
graphs without their weights, and a list of where each weight lies in the official file. build.mjs
puts them together again, from the official file and without lc0.

Needs onnx and numpy. Only for whoever adds a network.
"""

import gzip
import hashlib
import json
import struct
import sys
from collections import defaultdict
from pathlib import Path

import numpy as np
import onnx
from onnx import TensorProto, helper, numpy_helper
from onnx.external_data_helper import set_external_data

PLACE = Path(__file__).parent.parent / "networks"
#: Weights below this size stay in the graph.
SMALL = 1024
ALIGNED = 16
PART = 8 * 1024 * 1024


def number_at(data: bytes, at: int) -> tuple[int, int]:
    """Read a varint of the protocol buffers."""
    value = shift = 0
    while True:
        byte = data[at]
        at += 1
        value |= (byte & 127) << shift
        shift += 7
        if byte < 128:
            return value, at


def fields(data: bytes, at: int, end: int):
    """List field, kind, and the value or the beginning and end of each entry."""
    while at < end:
        key, at = number_at(data, at)
        field, kind = key >> 3, key & 7
        if kind == 0:
            value, at = number_at(data, at)
            yield field, kind, value, 0
        elif kind == 2:
            size, at = number_at(data, at)
            yield field, kind, at, at + size
            at += size
        else:
            size = {1: 8, 5: 4}[kind]
            yield field, kind, at, at + size
            at += size


def layers_in(data: bytes, at: int, end: int, path: tuple = ()):
    """List the path and the values of every layer. A path is field, which one, field, …"""
    entries = list(fields(data, at, end))
    found = {field: (kind, a, z) for field, kind, a, z in entries}
    if [found.get(field, (None,))[0] for field in (1, 2, 3)] == [5, 5, 2]:
        assert found.get(4, (0, 1, 0))[1] == 1, "only LINEAR16 is known here"
        low, high = (struct.unpack_from("<f", data, found[field][1])[0] for field in (1, 2))
        numbers = np.frombuffer(data[found[3][1] : found[3][2]], "<u2").astype(np.float32)
        low, high = np.float32(low), np.float32(high)
        yield path, numbers / np.float32(65535) * (high - low) + low
        return
    seen: dict[int, int] = defaultdict(int)
    for field, kind, a, z in entries:
        if kind == 2:
            yield from layers_in(data, a, z, (*path, field, seen[field]))
            seen[field] += 1


def recipe(official: bytes, half: onnx.ModelProto) -> tuple[list, bytes]:
    """Find each weight of the graph in the official file, and put the weights in a row."""
    start, end = next(
        (a, z) for field, _, a, z in fields(official, 0, len(official)) if field == 10
    )
    by_size = defaultdict(list)
    for path, values in layers_in(official, start, end):
        by_size[values.size].append((path, values.astype(np.float16)))
    tensors, weights = [], bytearray()
    for each in half.graph.initializer:
        if each.data_type != TensorProto.FLOAT16 or len(each.raw_data) < SMALL:
            continue
        wanted = numpy_helper.to_array(each)
        for path, values in by_size[wanted.size]:
            if np.array_equal(values.reshape(wanted.shape), wanted):
                turned = 0
            elif wanted.ndim == 2 and np.array_equal(values.reshape(wanted.shape[::-1]).T, wanted):
                turned = wanted.shape[0]
            else:
                continue
            weights.extend(b"\0" * (-len(weights) % ALIGNED))
            tensors.append(
                {"name": each.name, "at": len(weights), "path": list(path), "rows": turned}
            )
            weights.extend(each.raw_data)
            break
        else:
            print(f"{each.name} isn't in the official file, so it stays in the graph.")
    return tensors, bytes(weights)


def without_weights(model: onnx.ModelProto, tensors: list, file: str) -> bytes:
    """Let the graph read its weights from the file. A graph in full precision widens them first."""
    places = {each["name"]: each["at"] for each in tensors}
    widened = []
    for each in model.graph.initializer:
        if each.name not in places:
            continue
        size = 2 * int(np.prod(each.dims))
        if each.data_type == TensorProto.FLOAT:
            name = each.name
            each.name = f"{name}/half"
            each.data_type = TensorProto.FLOAT16
            widened.append(helper.make_node("Cast", [each.name], [name], to=TensorProto.FLOAT))
            set_external_data(each, file, places[name], size)
        else:
            set_external_data(each, file, places[each.name], size)
        each.ClearField("raw_data")
    nodes = widened + list(model.graph.node)
    del model.graph.node[:]
    model.graph.node.extend(nodes)
    return model.SerializeToString(deterministic=True)


def about(data: bytes) -> dict:
    return {"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}


def main(name: str, official_file: str, half_file: str, full_file: str, address: str) -> None:
    packed = Path(official_file).read_bytes()
    half, full = onnx.load(half_file), onnx.load(full_file)
    tensors, weights = recipe(gzip.decompress(packed), half)
    graphs = {}
    for kind, model in (("f16", half), ("f32", full)):
        graph = without_weights(model, tensors, f"{name}.weights")
        file = f"{name}.{kind}.onnx"
        (PLACE / f"{file}.gz").write_bytes(gzip.compress(graph, 9, mtime=0))
        graphs[kind] = {"file": file, **about(graph)}
    parts = [about(weights[at : at + PART]) for at in range(0, len(weights), PART)]
    say = {
        "name": name,
        "official": {"address": address, **about(packed)},
        "graphs": graphs,
        "weights": {"file": f"{name}.weights", **about(weights), "parts": parts},
    }
    (PLACE / f"{name}.json").write_text(json.dumps(say, indent=2) + "\n", "utf-8", newline="\n")
    rows = ",\n".join(json.dumps([each["path"], each["rows"], each["at"]]) for each in tensors)
    (PLACE / f"{name}.weights.json").write_text(f"[\n{rows}\n]\n", "utf-8", newline="\n")
    print(f"{name}: {len(tensors)} weights, {len(weights)} bytes, {len(parts)} parts")


if __name__ == "__main__":
    main(*sys.argv[1:])
