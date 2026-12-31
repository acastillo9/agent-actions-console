#!/usr/bin/env python3
"""Minimal zero-dependency AWS SigV4 S3-compatible object storage CLI.

Supports Cloudflare R2, Backblaze B2, MinIO, AWS S3, and other S3-compatible
endpoints using Python 3 standard library only.

Secrets are read exclusively from a mode-0600 credentials file specified by
AAC_OFFHOST_S3_CREDENTIALS_FILE (never from argv, never logged).
"""

from __future__ import annotations

import datetime as dt
import hashlib
import hmac
import http.client
import json
import os
import re
import ssl
import stat
import sys
import time
import urllib.parse
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Dict, List, Optional, Tuple

EMPTY_SHA256 = hashlib.sha256(b"").hexdigest()
MAX_SINGLE_PUT_BYTES = 5 * 1024 * 1024 * 1024  # 5 GiB S3 single-PUT limit
MAX_LIST_PAGES = 1000
CHUNK_SIZE = 65536
BUCKET_RE = re.compile(r"^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$")
REGION_RE = re.compile(r"^[a-z0-9-]{1,64}$")
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")


class S3Error(RuntimeError):
    """Sanitized operational error (never includes credentials)."""


def aws_uri_encode(value: str, encode_slash: bool = True) -> str:
    safe = "-_.~" if encode_slash else "-_.~/"
    return urllib.parse.quote(value, safe=safe)


def hmac_sha256(key: bytes, msg: str) -> bytes:
    return hmac.new(key, msg.encode("utf-8"), hashlib.sha256).digest()


def sha256_file(path: Path) -> Tuple[str, int]:
    digest = hashlib.sha256()
    total = 0
    with path.open("rb") as fh:
        while True:
            chunk = fh.read(CHUNK_SIZE)
            if not chunk:
                break
            digest.update(chunk)
            total += len(chunk)
    return digest.hexdigest(), total


def load_credentials(path_str: str) -> Tuple[str, str]:
    if not path_str or "CHANGE_ME" in path_str:
        raise S3Error("S3 credentials file path is not configured")
    cred_path = Path(path_str)
    if not cred_path.is_file():
        raise S3Error("S3 credentials file is missing")
    mode = stat.S_IMODE(cred_path.stat().st_mode)
    if mode != 0o600:
        raise S3Error(f"S3 credentials file must be mode 600 (found {oct(mode)[2:]})")

    values: Dict[str, str] = {}
    for raw_line in cred_path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[len("export ") :].strip()
        if "=" not in line:
            continue
        key, val = line.split("=", 1)
        key = key.strip()
        val = val.strip()
        if len(val) >= 2 and ((val[0] == val[-1] == '"') or (val[0] == val[-1] == "'")):
            val = val[1:-1]
        values[key] = val

    access_key = values.get("AWS_ACCESS_KEY_ID", "")
    secret_key = values.get("AWS_SECRET_ACCESS_KEY", "")
    if (
        not access_key
        or not secret_key
        or "CHANGE_ME" in access_key
        or "CHANGE_ME" in secret_key
    ):
        raise S3Error("S3 credentials file missing AWS_ACCESS_KEY_ID or AWS_SECRET_ACCESS_KEY")
    return access_key, secret_key


class S3Client:
    def __init__(self) -> None:
        endpoint = os.environ.get("AAC_OFFHOST_S3_ENDPOINT", "").strip().rstrip("/")
        bucket = os.environ.get("AAC_OFFHOST_S3_BUCKET", "").strip()
        region = os.environ.get("AAC_OFFHOST_S3_REGION", "auto").strip()
        addressing = os.environ.get("AAC_OFFHOST_S3_ADDRESSING_STYLE", "path").strip() or "path"
        creds_file = os.environ.get("AAC_OFFHOST_S3_CREDENTIALS_FILE", "").strip()

        if not endpoint or "CHANGE_ME" in endpoint:
            raise S3Error("S3 endpoint is not configured")
        parsed = urllib.parse.urlsplit(endpoint)
        if parsed.username or parsed.password or parsed.query or parsed.fragment:
            raise S3Error("S3 endpoint must not contain credentials, query, or fragment")
        hostname = (parsed.hostname or "").lower()
        if not hostname:
            raise S3Error("S3 endpoint hostname is missing")
        if parsed.scheme == "https":
            pass
        elif parsed.scheme == "http" and hostname in ("127.0.0.1", "localhost"):
            pass
        else:
            raise S3Error("S3 endpoint must use HTTPS (or loopback HTTP for local tests)")
        if parsed.path not in ("", "/"):
            raise S3Error("S3 endpoint must not contain a path; configure bucket and prefix separately")

        if not bucket or "CHANGE_ME" in bucket or ".." in bucket or not BUCKET_RE.match(bucket):
            raise S3Error("invalid S3 bucket name")
        if not region or "CHANGE_ME" in region or not REGION_RE.match(region):
            raise S3Error("invalid S3 region")
        if addressing not in ("path", "virtual"):
            raise S3Error("invalid S3 addressing style (expected path or virtual)")

        self.scheme = parsed.scheme
        self.hostname = hostname
        self.port = parsed.port
        self.bucket = bucket
        self.region = region
        self.addressing = addressing
        self.access_key, self.secret_key = load_credentials(creds_file)
        self.ssl_context = ssl.create_default_context() if self.scheme == "https" else None

    def _host_and_path(self, key: str) -> Tuple[str, str, str]:
        clean_key = key.lstrip("/")
        if self.addressing == "virtual":
            connect_host = f"{self.bucket}.{self.hostname}"
            raw_path = f"/{clean_key}" if clean_key else "/"
        else:
            connect_host = self.hostname
            raw_path = f"/{self.bucket}/{clean_key}" if clean_key else f"/{self.bucket}"

        default_port = 443 if self.scheme == "https" else 80
        if self.port is not None and self.port != default_port:
            host_header = f"{connect_host}:{self.port}"
        else:
            host_header = connect_host
        return connect_host, host_header, raw_path

    def _sign_headers(
        self,
        method: str,
        host_header: str,
        raw_path: str,
        query_params: List[Tuple[str, str]],
        payload_sha256: str,
        extra_headers: Optional[Dict[str, str]] = None,
    ) -> Tuple[str, Dict[str, str]]:
        now = dt.datetime.now(dt.timezone.utc)
        amz_date = now.strftime("%Y%m%dT%H%M%SZ")
        date_stamp = now.strftime("%Y%m%d")

        headers: Dict[str, str] = {
            "host": host_header,
            "x-amz-content-sha256": payload_sha256,
            "x-amz-date": amz_date,
        }
        if extra_headers:
            for k, v in extra_headers.items():
                headers[k.lower()] = v.strip()

        canonical_uri = aws_uri_encode(raw_path, encode_slash=False)
        encoded_query = sorted(
            (aws_uri_encode(k, True), aws_uri_encode(v, True)) for k, v in query_params
        )
        canonical_query = "&".join(f"{k}={v}" for k, v in encoded_query)

        sorted_header_keys = sorted(headers.keys())
        canonical_headers = "".join(
            f"{k}:{' '.join(headers[k].split())}\n" for k in sorted_header_keys
        )
        signed_headers = ";".join(sorted_header_keys)

        canonical_request = "\n".join(
            [
                method,
                canonical_uri,
                canonical_query,
                canonical_headers,
                signed_headers,
                payload_sha256,
            ]
        )
        scope = f"{date_stamp}/{self.region}/s3/aws4_request"
        string_to_sign = "\n".join(
            [
                "AWS4-HMAC-SHA256",
                amz_date,
                scope,
                hashlib.sha256(canonical_request.encode("utf-8")).hexdigest(),
            ]
        )

        k_date = hmac_sha256(f"AWS4{self.secret_key}".encode("utf-8"), date_stamp)
        k_region = hmac_sha256(k_date, self.region)
        k_service = hmac_sha256(k_region, "s3")
        k_signing = hmac_sha256(k_service, "aws4_request")
        signature = hmac.new(
            k_signing, string_to_sign.encode("utf-8"), hashlib.sha256
        ).hexdigest()

        auth_header = (
            f"AWS4-HMAC-SHA256 Credential={self.access_key}/{scope}, "
            f"SignedHeaders={signed_headers}, Signature={signature}"
        )

        request_headers = {k: v for k, v in headers.items() if k != "host"}
        request_headers["Host"] = host_header
        request_headers["Authorization"] = auth_header
        target = f"{canonical_uri}?{canonical_query}" if canonical_query else canonical_uri
        return target, request_headers

    def _open_connection(self, connect_host: str, timeout: int) -> http.client.HTTPConnection:
        if self.scheme == "https":
            return http.client.HTTPSConnection(
                connect_host, self.port or 443, timeout=timeout, context=self.ssl_context
            )
        return http.client.HTTPConnection(connect_host, self.port or 80, timeout=timeout)

    def _request_with_retries(
        self,
        method: str,
        key: str,
        query_params: Optional[List[Tuple[str, str]]] = None,
        extra_headers: Optional[Dict[str, str]] = None,
        file_path: Optional[Path] = None,
        payload_sha256: str = EMPTY_SHA256,
        timeout: int = 30,
        stream_handler=None,
    ) -> Tuple[int, Dict[str, str], bytes]:
        query = query_params or []
        connect_host, host_header, raw_path = self._host_and_path(key)
        content_length = file_path.stat().st_size if file_path is not None else 0

        last_err: Optional[str] = None
        for attempt in range(3):
            conn: Optional[http.client.HTTPConnection] = None
            try:
                req_extra = dict(extra_headers or {})
                if file_path is not None:
                    req_extra["content-length"] = str(content_length)
                target, req_headers = self._sign_headers(
                    method, host_header, raw_path, query, payload_sha256, req_extra
                )
                conn = self._open_connection(connect_host, timeout=timeout)
                conn.putrequest(method, target, skip_host=True, skip_accept_encoding=True)
                for hk, hv in req_headers.items():
                    conn.putheader(hk, hv)
                conn.endheaders()

                if file_path is not None:
                    with file_path.open("rb") as fh:
                        while True:
                            chunk = fh.read(CHUNK_SIZE)
                            if not chunk:
                                break
                            conn.send(chunk)

                resp = conn.getresponse()
                resp_headers = {k.lower(): v for k, v in resp.getheaders()}
                status = resp.status
                if stream_handler is not None and 200 <= status < 300:
                    stream_handler(resp)
                    body = b""
                else:
                    body = resp.read()

                if status in (429, 500, 502, 503, 504) and attempt < 2:
                    time.sleep(attempt + 1)
                    continue
                return status, resp_headers, body
            except (OSError, http.client.HTTPException) as exc:
                last_err = type(exc).__name__
                if attempt < 2:
                    time.sleep(attempt + 1)
                    continue
                raise S3Error(f"S3 {method} network error ({last_err})") from None
            finally:
                if conn is not None:
                    try:
                        conn.close()
                    except Exception:
                        pass
        raise S3Error(f"S3 {method} failed after retries ({last_err or 'unknown'})")

    def put_object(
        self, key: str, local_file: Path, content_type: str, meta_sha256: Optional[str]
    ) -> None:
        if not local_file.is_file():
            raise S3Error("upload source file does not exist")
        digest, size = sha256_file(local_file)
        if size > MAX_SINGLE_PUT_BYTES:
            raise S3Error("upload file exceeds 5 GiB single-object S3 limit")
        extra: Dict[str, str] = {"content-type": content_type}
        if meta_sha256:
            if not SHA256_RE.match(meta_sha256):
                raise S3Error("invalid sha256 metadata value")
            extra["x-amz-meta-sha256"] = meta_sha256
        status, _, _ = self._request_with_retries(
            "PUT",
            key,
            extra_headers=extra,
            file_path=local_file,
            payload_sha256=digest,
            timeout=180,
        )
        if status not in (200, 201, 204):
            raise S3Error(f"S3 PUT failed with HTTP {status}")

    def head_object(self, key: str) -> Dict[str, object]:
        status, headers, _ = self._request_with_retries("HEAD", key, timeout=30)
        if status != 200:
            raise S3Error(f"S3 HEAD failed with HTTP {status}")
        try:
            content_length = int(headers.get("content-length", "-1"))
        except ValueError:
            content_length = -1
        return {
            "contentLength": content_length,
            "sha256Meta": headers.get("x-amz-meta-sha256", ""),
            "etag": headers.get("etag", ""),
        }

    def get_object(self, key: str, dest_file: Path) -> None:
        dest_file.parent.mkdir(parents=True, exist_ok=True)
        tmp_path = dest_file.parent / f".{dest_file.name}.tmp.{os.getpid()}"
        try:
            def _write_stream(resp: http.client.HTTPResponse) -> None:
                expected_hdr = resp.getheader("Content-Length")
                expected_len = int(expected_hdr) if expected_hdr and expected_hdr.isdigit() else None
                total_read = 0
                fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
                with os.fdopen(fd, "wb") as out:
                    while True:
                        chunk = resp.read(CHUNK_SIZE)
                        if not chunk:
                            break
                        out.write(chunk)
                        total_read += len(chunk)
                if expected_len is not None and total_read != expected_len:
                    raise http.client.IncompleteRead(b"", expected_len - total_read)
                os.chmod(tmp_path, 0o600)

            status, _, _ = self._request_with_retries(
                "GET", key, timeout=180, stream_handler=_write_stream
            )
            if status != 200:
                raise S3Error(f"S3 GET failed with HTTP {status}")
            os.replace(tmp_path, dest_file)
            os.chmod(dest_file, 0o600)
        except Exception:
            if tmp_path.exists():
                try:
                    tmp_path.unlink()
                except OSError:
                    pass
            raise

    def verify_sha256(self, key: str, expected_sha256: str) -> str:
        if not SHA256_RE.match(expected_sha256):
            raise S3Error("expected sha256 is invalid")
        digest = hashlib.sha256()

        def _hash_stream(resp: http.client.HTTPResponse) -> None:
            nonlocal digest
            digest = hashlib.sha256()
            expected_hdr = resp.getheader("Content-Length")
            expected_len = int(expected_hdr) if expected_hdr and expected_hdr.isdigit() else None
            total_read = 0
            while True:
                chunk = resp.read(CHUNK_SIZE)
                if not chunk:
                    break
                digest.update(chunk)
                total_read += len(chunk)
            if expected_len is not None and total_read != expected_len:
                raise http.client.IncompleteRead(b"", expected_len - total_read)

        status, _, _ = self._request_with_retries(
            "GET", key, timeout=180, stream_handler=_hash_stream
        )
        if status != 200:
            raise S3Error(f"S3 GET verify failed with HTTP {status}")
        actual = digest.hexdigest()
        if not hmac.compare_digest(actual, expected_sha256):
            raise S3Error("remote S3 object SHA-256 mismatch")
        return actual

    def list_objects(self, prefix: str) -> List[Dict[str, object]]:
        items: List[Dict[str, object]] = []
        continuation: Optional[str] = None
        for _ in range(MAX_LIST_PAGES):
            query: List[Tuple[str, str]] = [("list-type", "2")]
            if prefix:
                query.append(("prefix", prefix))
            if continuation:
                query.append(("continuation-token", continuation))
            status, _, body = self._request_with_retries("GET", "", query_params=query, timeout=30)
            if status != 200:
                raise S3Error(f"S3 ListObjectsV2 failed with HTTP {status}")
            try:
                root = ET.fromstring(body)
            except ET.ParseError:
                raise S3Error("S3 ListObjectsV2 returned malformed XML") from None

            def _tag(name: str) -> str:
                if root.tag.startswith("{"):
                    ns = root.tag.split("}", 1)[0] + "}"
                    return ns + name
                return name

            for elem in root.findall(_tag("Contents")):
                key_el = elem.find(_tag("Key"))
                size_el = elem.find(_tag("Size"))
                mod_el = elem.find(_tag("LastModified"))
                if key_el is None or not key_el.text:
                    continue
                items.append(
                    {
                        "key": key_el.text,
                        "size": int(size_el.text) if size_el is not None and size_el.text else 0,
                        "lastModified": mod_el.text if mod_el is not None and mod_el.text else "",
                    }
                )

            trunc_el = root.find(_tag("IsTruncated"))
            is_truncated = trunc_el is not None and (trunc_el.text or "").lower() == "true"
            if not is_truncated:
                return items
            next_el = root.find(_tag("NextContinuationToken"))
            if next_el is None or not next_el.text or next_el.text == continuation:
                raise S3Error("S3 ListObjectsV2 truncated without advancing continuation token")
            continuation = next_el.text
        raise S3Error("S3 ListObjectsV2 exceeded maximum page bound")

    def delete_object(self, key: str) -> None:
        status, _, _ = self._request_with_retries("DELETE", key, timeout=30)
        if status not in (200, 204, 404):
            raise S3Error(f"S3 DELETE failed with HTTP {status}")


def main(argv: List[str]) -> int:
    if len(argv) < 2:
        sys.stderr.write(
            "Usage: s3-sigv4.py <put|head|get|verify-sha256|list|delete> ...\n"
        )
        return 2
    cmd = argv[1]
    try:
        client = S3Client()
        if cmd == "put":
            if len(argv) < 4:
                raise S3Error("put requires <key> <local-file>")
            key = argv[2]
            local_file = Path(argv[3])
            content_type = "application/octet-stream"
            meta_sha: Optional[str] = None
            idx = 4
            while idx < len(argv):
                if argv[idx] == "--content-type" and idx + 1 < len(argv):
                    content_type = argv[idx + 1]
                    idx += 2
                elif argv[idx] == "--meta-sha256" and idx + 1 < len(argv):
                    meta_sha = argv[idx + 1]
                    idx += 2
                else:
                    raise S3Error(f"unknown put argument: {argv[idx]}")
            client.put_object(key, local_file, content_type, meta_sha)
            return 0
        if cmd == "head":
            if len(argv) != 3:
                raise S3Error("head requires <key>")
            print(json.dumps(client.head_object(argv[2])))
            return 0
        if cmd == "get":
            if len(argv) != 4:
                raise S3Error("get requires <key> <dest-file>")
            client.get_object(argv[2], Path(argv[3]))
            return 0
        if cmd == "verify-sha256":
            if len(argv) != 4:
                raise S3Error("verify-sha256 requires <key> <expected-sha256>")
            actual = client.verify_sha256(argv[2], argv[3])
            print(actual)
            return 0
        if cmd == "list":
            prefix = argv[2] if len(argv) >= 3 else ""
            if len(argv) > 3:
                raise S3Error("list accepts at most one <prefix> argument")
            print(json.dumps(client.list_objects(prefix)))
            return 0
        if cmd == "delete":
            if len(argv) != 3:
                raise S3Error("delete requires <key>")
            client.delete_object(argv[2])
            return 0
        raise S3Error(f"unsupported subcommand: {cmd}")
    except S3Error as err:
        sys.stderr.write(f"s3-sigv4: {err}\n")
        return 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
