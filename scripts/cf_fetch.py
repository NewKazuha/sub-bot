import sys
import argparse
import json
from curl_cffi import requests


def main():
    parser = argparse.ArgumentParser(description="Fetch URL impersonating Chrome to bypass Cloudflare")
    parser.add_argument("url", help="Target URL")
    parser.add_argument("--cookie", help="Cookie header string", default="")
    parser.add_argument("--cookie-stdin", action="store_true", help="Read the cookie header from stdin")
    parser.add_argument("--method", choices=["GET", "POST"], default="GET")
    parser.add_argument("--body-stdin", action="store_true", help="Read the POST body from stdin")
    parser.add_argument("--content-type", default="", help="Content-Type for a POST body")
    parser.add_argument("--require-ok", action="store_true", help="Fail on a non-2xx response")
    parser.add_argument("--location-only", action="store_true", help="Print a redirect Location instead of refusing it")
    parser.add_argument("--max-bytes", type=int, default=0, help="Refuse a response larger than this many bytes")
    parser.add_argument("--body-out", default="", help="Write a 2xx response body to this file instead of stdout")
    parser.add_argument("--meta-out", default="", help="Write response metadata JSON to this file")
    parser.add_argument("--timeout", type=float, default=30, help="Request timeout in seconds")
    args = parser.parse_args()

    headers = {}
    if args.cookie_stdin:
        cookie = sys.stdin.read()
        if cookie:
            headers["cookie"] = cookie
    elif args.cookie:
        headers["cookie"] = args.cookie
    if args.content_type:
        headers["content-type"] = args.content_type

    data = None
    if args.method == "POST":
        data = sys.stdin.read() if args.body_stdin else ""

    try:
        # Never let curl_cffi auto-follow a Location: an attacker page can
        # 302 us into cloud metadata / loopback and the Node caller has no
        # visibility into the hops. Fail closed on any 3xx instead.
        if args.method == "POST":
            res = requests.post(
                args.url,
                headers=headers,
                data=data,
                impersonate="chrome120",
                timeout=args.timeout,
                allow_redirects=False
            )
        else:
            res = requests.get(
                args.url,
                headers=headers,
                impersonate="chrome120",
                timeout=args.timeout,
                allow_redirects=False
            )
        if args.meta_out:
            try:
                with open(args.meta_out, "w", encoding="utf-8") as fh:
                    json.dump({
                        "status": res.status_code,
                        "content_type": res.headers.get("content-type", ""),
                        "content_length": res.headers.get("content-length", ""),
                        "location": res.headers.get("location", ""),
                    }, fh)
            except Exception as meta_error:
                sys.stderr.write(f"cf_fetch error: metadata write failed: {meta_error}\n")
                sys.exit(1)
        if 300 <= res.status_code < 400:
            if args.location_only:
                location = res.headers.get("location", "")
                if not location:
                    sys.stderr.write("cf_fetch error: redirect without location\n")
                    sys.exit(1)
                sys.stdout.buffer.write(location.encode("utf-8"))
                sys.exit(0)
            if args.meta_out:
                sys.exit(3)
            sys.stderr.write("cf_fetch error: redirect refused (3xx not followed)\n")
            sys.exit(1)
        if args.location_only:
            sys.stderr.write(f"cf_fetch error: no redirect ({res.status_code})\n")
            sys.exit(1)
        if args.require_ok and not (200 <= res.status_code < 300):
            sys.stderr.write(f"cf_fetch error: HTTP {res.status_code}\n")
            sys.exit(1)
        if args.max_bytes > 0:
            declared = res.headers.get("content-length")
            try:
                if declared is not None and int(declared) > args.max_bytes:
                    sys.stderr.write("cf_fetch error: response too large\n")
                    sys.exit(1)
            except ValueError:
                pass
            if len(res.content) > args.max_bytes:
                sys.stderr.write("cf_fetch error: response too large\n")
                sys.exit(1)
        if args.body_out:
            with open(args.body_out, "wb") as fh:
                fh.write(res.content)
            sys.exit(0)
        sys.stdout.buffer.write(res.content)
        sys.exit(0)
    except SystemExit:
        raise
    except Exception as e:
        # Do not echo the exception text: it can contain the request URL (and
        # its query tokens) or response details that must not reach logs.
        sys.stderr.write(f"cf_fetch error: request failed ({type(e).__name__})\n")
        sys.exit(1)


if __name__ == "__main__":
    main()
