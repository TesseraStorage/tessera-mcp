#!/bin/sh
# Deterministic stub of the tessera CLI for the HOSTED tests.
#
# Unlike test/fake-tessera.sh this one keeps a tiny per-TESSERA_HOME state:
#   - `login --api-key <tsk_...> "<phrase>"` writes $TESSERA_HOME/config.json
#     (and refuses an empty phrase the way the real CLI does);
#   - `signup --json` prints one-time api_key + recovery_phrase and writes the
#     same config.json;
#   - upload/download move bytes through $TESSERA_HOME/store/.
if [ -n "$FAKE_TESSERA_LOG" ]; then
  printf '%s\n' "$*" >> "$FAKE_TESSERA_LOG"
fi
home="${TESSERA_HOME:-$HOME/.tessera}"

store_key() {
  printf '%s' "$1" | tr '/' '_'
}

case "$1" in
  login)
    shift
    api=""
    phrase=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --api-key) api="$2"; shift 2 ;;
        --force) shift ;;
        *) phrase="$1"; shift ;;
      esac
    done
    if [ "$api" = "tsk_bad" ]; then
      printf '%s\n' "ERROR: API key rejected: invalid API key" >&2
      exit 1
    fi
    if [ -z "$api" ]; then
      printf '%s\n' "ERROR: --api-key needs your tsk_... API key" >&2
      exit 1
    fi
    if [ -z "$phrase" ]; then
      printf '%s\n' 'ERROR: this account already has a storage identity — provide your 12-word recovery phrase to restore it: tessera login "<words>" (or set TESSERA_PHRASE)' >&2
      exit 1
    fi
    mkdir -p "$home"
    acct="acc_fake_$(printf '%s' "$api" | tail -c 4)"
    case "$api" in tsk_new_*) acct="acc_new" ;; esac
    printf '{"account_id":"%s","app_id":"app_fake","api_key":"%s"}\n' "$acct" "$api" > "$home/config.json"
    printf '{"logged_in":true,"account_id":"%s"}\n' "$acct"
    ;;
  signup)
    shift
    name=""
    email=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --name) name="$2"; shift 2 ;;
        --contact-email) email="$2"; shift 2 ;;
        --json) shift ;;
        *) shift ;;
      esac
    done
    mkdir -p "$home"
    printf '{"account_id":"acc_new","app_id":"app_new","api_key":"tsk_new_%s","recovery_phrase":"one two three four five six seven eight nine ten eleven twelve","logged_in":true}\n' "$name" > "$home/signup.json"
    printf '{"account_id":"acc_new","app_id":"app_new","api_key":"tsk_new_%s"}\n' "$name" > "$home/config.json"
    cat "$home/signup.json"
    ;;
  whoami)
    if [ -f "$home/config.json" ]; then
      acct="$(sed -n 's/.*"account_id":"\([^"]*\)".*/\1/p' "$home/config.json")"
      printf '{"account_id":"%s","home":"%s"}\n' "$acct" "$home"
    else
      printf '%s\n' '{"logged_in":false}'
    fi
    ;;
  status)
    printf '{"ready":true,"home":"%s","files":3,"bytes":123456}\n' "$home"
    ;;
  account)
    printf '{"account_id":"acc_fake","balance_usd":1.5}\n'
    ;;
  list)
    printf '%s\n' '[{"path":"a.txt","size":10}]'
    ;;
  upload)
    local="$2"
    shift 2
    remote=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --as) remote="$2"; shift 2 ;;
        *) shift ;;
      esac
    done
    if [ ! -f "$local" ]; then
      printf 'upload: no such file: %s\n' "$local" >&2
      exit 1
    fi
    if [ -z "$remote" ]; then
      printf '%s\n' "upload: --as is required" >&2
      exit 1
    fi
    mkdir -p "$home/store"
    cp "$local" "$home/store/$(store_key "$remote")"
    printf '{"path":"%s","size":%s}\n' "$remote" "$(wc -c < "$local" | tr -d ' ')"
    ;;
  download)
    remote="$2"
    shift 2
    out=""
    offset=""
    length=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --out) out="$2"; shift 2 ;;
        --offset) offset="$2"; shift 2 ;;
        --length) length="$2"; shift 2 ;;
        *) shift ;;
      esac
    done
    src="$home/store/$(store_key "$remote")"
    if [ ! -f "$src" ]; then
      printf 'download: not found: %s\n' "$remote" >&2
      exit 1
    fi
    if [ -z "$out" ]; then
      out="$(basename "$remote")"
    fi
    if [ -n "$offset" ] || [ -n "$length" ]; then
      skip="${offset:-0}"
      if [ -n "$length" ]; then
        dd if="$src" of="$out" bs=1 skip="$skip" count="$length" 2>/dev/null
      else
        dd if="$src" of="$out" bs=1 skip="$skip" 2>/dev/null
      fi
    else
      cp "$src" "$out"
    fi
    printf 'downloaded %s\n' "$remote"
    ;;
  find)
    printf '%s\n' '[{"path":"a.txt"}]'
    ;;
  delete)
    remote="$2"
    rm -f "$home/store/$(store_key "$remote")"
    printf 'deleted %s\n' "$remote"
    ;;
  topup)
    printf '{"amount_usd":%s}\n' "$2"
    ;;
  *) printf 'fake-tessera-hosted: unknown command: %s\n' "$*" >&2; exit 2 ;;
esac
