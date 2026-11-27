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
deployed)
	limit="${2:-900}"
	sha="$(git rev-parse HEAD)"
	if ! git merge-base --is-ancestor "$sha" origin/main; then
		echo "HEAD ${sha:0:7} is not on origin/main. Push it first."
		exit 1
	fi
	start=$SECONDS
	while :; do
		run="$(gh run list --commit "$sha" --event push --limit 1 --json databaseId,status,conclusion \
			--jq '.[0] | "\(.databaseId) \(.status) \(.conclusion)"' 2>/dev/null)"
		read -r id status conclusion <<<"${run:-none waiting none}"
		deploy=none
		[ "$status" = completed ] && deploy="$(gh run view "$id" --json jobs --jq '.jobs[] | select(.name == "deploy") | .conclusion')"
		echo "$(date -u +%H:%M:%S) ${sha:0:7} run ${id} ${status} ${conclusion:-none}, deploy ${deploy:-none}"
		if [ "$status" = completed ]; then
			[ "$conclusion" = success ] && [ "$deploy" = success ] && echo "DEPLOYED ${sha:0:7}" && exit 0
			echo "NOT DEPLOYED: see gh run view $id --log-failed"
			exit 1
		fi
		if [ $((SECONDS - start)) -ge "$limit" ]; then
			echo "TIMED OUT after ${limit}s waiting for the run of ${sha:0:7}"
			exit 1
		fi
		sleep 10
	done
	;;
*)
	echo "usage: verify.sh run-dir | doctor [base-url] | deployed [timeout-seconds]" >&2
	exit 2
	;;
esac
