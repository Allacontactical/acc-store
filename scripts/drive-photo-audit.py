#!/usr/bin/env python3
"""Produce a private Drive inventory, unconfirmed card candidates and visual review queue."""
import argparse
import collections
import csv
import hashlib
import json
import re
import unicodedata
from pathlib import Path

from PIL import Image, ImageOps, ImageStat

Image.MAX_IMAGE_PIXELS = 30_000_000
CYRILLIC = dict(zip("абвгдеёжзийклмнопрстуфхцчшщъыьэюяіїєґ",
                    "a b v g d e e zh z i i k l m n o p r s t u f h ts ch sh shch _ y _ e yu ya i i ye g".split()))
ALIASES = {"finnhant": "finnhunt", "finhant": "finnhunt", "hant": "hunt", "puri": "pure",
           "kuiu": "kuiu", "kabelas": "cabelas", "keilend": "kayland", "rokki": "rocky",
           "roky": "rocky", "roki": "rocky", "dreik": "drake", "browning": "browning",
           "brauning": "browning", "shevale": "chevalier"}
STOP = set("photo foto original img dsc jpg jpeg png webp hunting mislivska mislivski model rozmir razmer razmery "
           "kamuflyazh kamufliazh camo camouflage kurta kurtka kurtki kostyum kostium kostyumy shapka kepka "
           "botinki sapogi pid z dlya dlia novyi originalni originalny plius chernyi zelenyi seryi".split())


def tokens(text):
    ascii_text = "".join(CYRILLIC.get(char, char) for char in unicodedata.normalize("NFKC", text).casefold())
    return {ALIASES.get(word, word) for word in re.findall(r"[a-z][a-z0-9]{3,}", ascii_text)} - STOP


def card_candidates(files, products):
    by_token = collections.defaultdict(set)
    ids = {str(row["id"]) for row in products}
    for row in products:
        for token in tokens(f"{row.get('brand', '')} {row['title']}"):
            by_token[token].add(str(row["id"]))
    for row in files:
        literal = set(re.findall(r"(?<!\d)\d{8,}(?!\d)", row["name"])) & ids
        shared = collections.defaultdict(set)
        for token in tokens(row["name"]):
            cards = by_token[token]
            if 0 < len(cards) <= 12:
                for card in cards:
                    shared[card].add(token)
        candidates = literal | {key for key, words in shared.items() if len(words) >= 2}
        yield row, sorted(candidates)


def visual_features(path):
    with Image.open(path, formats=["JPEG", "PNG", "WEBP"]) as image:
        photo = ImageOps.exif_transpose(image).convert("RGB")
        tiny = photo.convert("L").resize((9, 8), Image.Resampling.LANCZOS)
        pixels = list(tiny.tobytes())
        bits = sum((pixels[y * 9 + x] > pixels[y * 9 + x + 1]) << (y * 8 + x)
                   for y in range(8) for x in range(8))
        color = ImageStat.Stat(photo.resize((12, 12))).mean
        return bits, color


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("catalog", type=Path)
    parser.add_argument("inventory", type=Path, help="Drive files JSONL with id, name, folder, mime and size")
    parser.add_argument("output", type=Path)
    parser.add_argument("--checksums", type=Path, help="JSON list of Drive file ID and provider SHA-256 pairs")
    parser.add_argument("--visual", type=Path, help="Private JSON mapping Drive file IDs to downloaded local paths")
    args = parser.parse_args()
    files = [json.loads(line) for line in args.inventory.read_text(encoding="utf-8").splitlines()]
    products = json.loads(args.catalog.read_text(encoding="utf-8"))
    hashes = dict(json.loads(args.checksums.read_text())) if args.checksums else {}
    allowed_ids = {row["id"] for row in files}
    drawn = {}
    if args.visual:
        for file_id, raw_path in json.loads(args.visual.read_text()).items():
            if file_id not in allowed_ids:
                raise ValueError("Visual file absent from inventory")
            path = Path(raw_path)
            digest = hashlib.sha256(path.read_bytes()).hexdigest()
            if hashes.get(file_id) not in (None, digest):
                raise ValueError(f"Drive bytes changed for {file_id}")
            hashes[file_id] = digest
            drawn[file_id] = visual_features(path)
    args.output.mkdir(mode=0o700)
    groups = collections.defaultdict(list)
    candidate_files = 0
    candidate_cards = set()
    with (args.output / "inventory.csv").open("x", newline="", encoding="utf-8-sig") as output:
        writer = csv.writer(output)
        writer.writerow(["drive_file_id", "folder", "file_name", "mime", "size", "sha256", "candidate_card_ids", "status"])
        for row, candidates in card_candidates(files, products):
            for key in ("folder", "name"):
                if row[key].startswith(("=", "+", "-", "@", "\t", "\r", "\n")):
                    row[key] = "'" + row[key]
            digest = hashes.get(row["id"])
            if digest:
                groups[digest].append(row["id"])
            candidate_files += bool(candidates)
            candidate_cards.update(candidates)
            writer.writerow([row["id"], row["folder"], row["name"], row["mime"], row["size"], digest,
                             " ".join(candidates), "candidate" if candidates else "unassigned"])
    duplicates = {key: ids for key, ids in groups.items() if len(ids) > 1}
    similar = []
    ordered = sorted(drawn)
    for i, first in enumerate(ordered):
        for second in ordered[i + 1:]:
            if hashes[first] == hashes[second]:
                continue
            a, ac = drawn[first]
            b, bc = drawn[second]
            distance = (a ^ b).bit_count()
            if distance <= 20:
                color_delta = round(sum(abs(x - y) for x, y in zip(ac, bc)) / 3, 2)
                similar.append([first, second, distance, color_delta, "manual_review"])
    with (args.output / "visual-review.csv").open("x", newline="", encoding="utf-8-sig") as output:
        writer = csv.writer(output)
        writer.writerow(["drive_id_a", "drive_id_b", "dhash_distance", "mean_color_delta", "status"])
        writer.writerows(sorted(similar, key=lambda row: (row[2], row[0], row[1])))
    summary = {"files": len(files), "catalog_cards": len(products), "hashed_files": sum(map(len, groups.values())),
               "duplicate_groups": len(duplicates), "duplicate_files": sum(map(len, duplicates.values())),
               "candidate_files": candidate_files, "candidate_cards": len(candidate_cards),
               "visually_sampled_files": len(drawn), "visual_candidate_pairs": len(similar)}
    (args.output / "duplicate-sha256.json").write_text(json.dumps(duplicates, indent=2) + "\n", encoding="utf-8")
    (args.output / "summary.json").write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(summary))


if __name__ == "__main__":
    main()
