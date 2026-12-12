import importlib.util
import io
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from PIL import Image

SPEC = importlib.util.spec_from_file_location("pipeline", Path(__file__).resolve().parents[1] / "scripts/drive-photo-pipeline.py")
pipeline = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(pipeline)


def png(color):
    with io.BytesIO() as stream:
        Image.new("RGB", (23, 16), color).save(stream, "PNG")
        return stream.getvalue()


class TestStore:
    def __init__(self, objects=None):
        self.objects = dict(objects or {})
        self.puts = []

    def call(self, operation, *args):
        if operation == "list-objects-v2":
            return {"Contents": [{"Key": key, "Size": len(data), "ETag": '"isolated"'}
                                 for key, data in self.objects.items()]}
        assert operation == "put-object" and args[4:6] == ("--if-none-match", "*")
        key = args[1]
        assert key not in self.objects
        self.objects[key] = Path(args[3]).read_bytes()
        self.puts.append(key)

    def read(self, key, etag=None):
        return self.objects[key], "image/webp"

    def fetch(self, url, mime):
        assert url.startswith(pipeline.PUBLIC) and mime == "image/webp"
        return self.objects[url.removeprefix(pipeline.PUBLIC)]


class PipelineTest(unittest.TestCase):
    def setUp(self):
        folder = self.enterContext(tempfile.TemporaryDirectory())
        self.root = Path(folder)
        self.catalog = [{"id": "3259489794", "title": "Existing item", "price": 13700}]
        self.photos = []
        for i in range(13):
            role = "original" if i < 11 else "marketing"
            data = png((i * 17, 40, 140))
            file_id = f"drive-sample-{i:02d}"
            (self.root / file_id).write_bytes(data)
            self.photos.append({"drive_file_id": file_id, "source_sha256": pipeline.sha(data), "mime": "image/png",
                                "size": len(data), "role": role, "marketing_approved": role == "marketing"})
        self.item = {"product_id": "draft:pure-hunt-grey-xl", "category": "Suits", "brand": "FINNHUNT",
                     "model": "Pure Hunt", "sku": "supplier-label", "color": "grey", "camouflage": "grey",
                     "size": "XL", "reviewed_by": "Isolated test", "evidence": "Synthetic fixture", "photos": self.photos}
        self.plan = {"catalog_sha256": pipeline.sha(json.dumps(self.catalog, separators=(",", ":")).encode()),
                     "items": [self.item]}
        pipeline.write_json(self.root / "catalog.json", self.catalog)

    def stage(self):
        pipeline.write_json(self.root / "plan.json", self.plan)
        args = SimpleNamespace(plan=self.root / "plan.json", catalog=self.root / "catalog.json",
                               output=self.root / "staged", source_dir=self.root)
        pipeline.stage(args)
        return args.output

    def test_stages_thirteen_without_modifying_catalog_and_reuses_existing_bytes(self):
        folder = self.stage()
        staged = pipeline.read_json(folder / "registry.json")["images"]
        self.assertEqual([row["position"] for row in staged], list(range(1, 14)))
        self.assertEqual([row["role"] for row in staged], ["original"] * 11 + ["marketing"] * 2)
        self.assertTrue(all(row["product_id"] == self.item["product_id"] for row in staged))
        self.assertEqual(pipeline.read_json(self.root / "catalog.json"), self.catalog)
        for row in staged:
            self.assertEqual((folder / "originals" / row["source_sha256"]).read_bytes(),
                             (self.root / row["drive_file_id"]).read_bytes())
        first = (folder / "webp" / (staged[0]["webp_sha256"] + ".webp")).read_bytes()
        store = TestStore({"old-name.webp": first})
        output = self.root / "verified.json"
        pipeline.verify_and_store(folder, output, store, store.fetch)
        self.assertEqual(len(store.puts), 12)
        self.assertEqual(pipeline.read_json(output)["images"][0]["r2_key"], "old-name.webp")
        pipeline.verify_and_store(folder, self.root / "verified-again.json", store, store.fetch)
        self.assertEqual(len(store.puts), 12)

    def test_unapproved_marketing_stops_before_any_staging(self):
        self.photos[-1]["marketing_approved"] = False
        with self.assertRaisesRegex(ValueError, "role approval"):
            self.stage()
        self.assertFalse((self.root / "staged").exists())

    def test_wrong_mime_rejected(self):
        self.photos[0]["mime"] = "image/jpeg"
        with self.assertRaisesRegex(ValueError, "MIME"):
            self.stage()
        self.assertFalse((self.root / "staged" / "registry.json").exists())

    def test_changed_source_rejected(self):
        (self.root / self.photos[0]["drive_file_id"]).write_bytes(png((8, 12, 40)))
        with self.assertRaisesRegex(ValueError, "bytes changed after review"):
            self.stage()
        self.assertFalse((self.root / "staged" / "registry.json").exists())

    def test_changed_webp_stops_before_r2_write(self):
        folder = self.stage()
        rows = pipeline.read_json(folder / "registry.json")["images"]
        (folder / "webp" / (rows[-1]["webp_sha256"] + ".webp")).write_bytes(b"changed")
        store = TestStore()
        with self.assertRaisesRegex(ValueError, "SHA-256"):
            pipeline.verify_and_store(folder, self.root / "verified.json", store, store.fetch)
        self.assertEqual(store.puts, [])

    def test_dry_run_compares_all_staged_objects_and_keeps_variant_metadata(self):
        folder = self.stage()
        registry = pipeline.read_json(folder / "registry.json")
        rows = registry["images"]
        body = (folder / "webp" / (rows[0]["webp_sha256"] + ".webp")).read_bytes()
        store = TestStore({"manual-upload.webp": body})
        output = self.root / "transfer-plan.json"
        pipeline.plan_r2(folder, output, store=store)
        result = pipeline.read_json(output)
        self.assertEqual(result["summary"]["exact_matches"], 1)
        self.assertEqual(result["summary"]["new_objects"], 12)
        self.assertEqual(result["summary"]["new_bytes"], sum(row["size"] for row in rows[1:]))
        self.assertEqual(result["images"][0]["url"], pipeline.PUBLIC + "manual-upload.webp")
        self.assertEqual(result["images"][1]["state"], "new_object_candidate")
        self.assertEqual(result["products"][0]["size"], "XL")
        self.assertEqual(result["products"][0]["camouflage"], "grey")
        self.assertEqual(pipeline.read_json(folder / "registry.json"), registry)
        self.assertEqual(store.puts, [])

    def test_admin_export_matches_existing_urls_without_asserting_bucket_absence(self):
        folder = self.stage()
        first = pipeline.read_json(folder / "registry.json")["images"][0]
        data = (folder / "webp" / (first["webp_sha256"] + ".webp")).read_bytes()
        store = TestStore({"manual-upload.webp": data})
        urls = self.root / "admin-export.txt"
        url = pipeline.PUBLIC + "manual-upload.webp"
        urls.write_text(f"{url}\n{url}\n", encoding="utf-8-sig")
        output = self.root / "export-plan.json"
        pipeline.plan_r2(folder, output, admin_urls=urls, fetch=store.fetch)
        result = pipeline.read_json(output)
        self.assertEqual(result["summary"]["exact_matches"], 1)
        self.assertEqual(result["summary"]["not_matched_in_export"], 12)
        self.assertNotIn("new_objects", result["summary"])
        self.assertEqual(result["images"][1]["state"], "unverified_outside_export")
        urls.write_text(url + "?redirect=1\n")
        with patch.object(store, "fetch") as fetch, self.assertRaisesRegex(ValueError, "stable ACC photo URLs"):
            pipeline.plan_r2(folder, self.root / "bad.json", admin_urls=urls, fetch=fetch)
        fetch.assert_not_called()

    def test_read_only_profile_never_dispatches_put(self):
        store = pipeline.S3("https://" + "a" * 32 + ".r2.cloudflarestorage.com", "review", read_only=True)
        with patch.object(pipeline.subprocess, "run") as cli, self.assertRaisesRegex(ValueError, "unavailable"):
            store.call("put-object", "--key", "unsafe.webp")
        cli.assert_not_called()


if __name__ == "__main__":
    unittest.main()
