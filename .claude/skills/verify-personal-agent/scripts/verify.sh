#!/usr/bin/env bash
set -u
cmd="${1:-}"
case "$cmd" in
run-dir)
	stamp="$(date -u +%Y%m%dT%H%M%SZ)"
	dir=".wrangler/verify/$stamp"
	mkdir -p "$dir"
	echo "RUN_DIR=$dir"
	echo "MARKER=VERIFY-$stamp"
	;;
doctor)
	base="${2:-http://localhost:8787}"
	fail=0
	health="$(curl --silent --output /dev/null --write-out '%{http_code}' --max-time 10 "$base/health" 2>/dev/null)"
	echo "health   $base/health -> ${health:-no answer}   (want 200)"
	[ "$health" = 200 ] || fail=1
	gate="$(curl --silent --output /dev/null --write-out '%{http_code}' --max-time 10 "$base/api/me" 2>/dev/null)"
	echo "gate     $base/api/me with no cookie -> ${gate:-no answer}   (want 401)"
	[ "$gate" = 401 ] || fail=1
	page="$(curl --silent --max-time 10 "$base/" 2>/dev/null | grep -c '<div id="root">')"
	echo "page     $base/ serves the web app -> $([ "$page" -ge 1 ] && echo yes || echo no)   (want yes)"
	[ "$page" -ge 1 ] || fail=1
	case "$base" in
	http://localhost:*)
		port="${base##*:}"
		owner="$(lsof -nP -iTCP:"$port" -sTCP:LISTEN 2>/dev/null | awk 'NR>1 {print $1 " pid " $2}' | sort -u | paste -sd, -)"
		echo "port     $port held by: ${owner:-nobody}   (want workerd, started by this run)"
		[ -n "$owner" ] || fail=1
		;;
	esac
	echo "commit   $(git rev-parse --short HEAD)$(git diff --quiet HEAD -- src web migrations wrangler.jsonc || echo ' plus uncommitted changes')"
	[ "$fail" = 0 ] && echo "DOCTOR OK" || echo "DOCTOR FAILED"
	exit "$fail"
	;;
*)
	echo "usage: verify.sh run-dir | doctor [base-url]" >&2
	exit 2
	;;
esac
