#!/bin/sh
# Deterministic stub of the tessera CLI for tests.
if [ -n "$FAKE_TESSERA_LOG" ]; then
  printf '%s\n' "$*" >> "$FAKE_TESSERA_LOG"
fi
case "$1" in
  status)   printf '%s\n' '{"ready":true,"files":3,"bytes":123456}' ;;
  whoami)   printf '%s\n' '{"account_id":"acc_test","name":"test"}' ;;
  account)  printf '%s\n' '{"account_id":"acc_test","balance_usd":1.5}' ;;
  list)
    if [ "$2" = "--fail" ]; then
      printf '%s\n' "list: something broke" >&2
      exit 1
    fi
    printf '%s\n' '[{"path":"a.txt","size":10}]' ;;
  upload)   printf '{"path":"%s","size":42}\n' "$2" ;;
  download) printf 'downloaded %s\n' "$2" ;;
  find)     printf '%s\n' '[{"path":"a.txt"}]' ;;
  topup)    printf '{"amount_usd":%s}\n' "$2" ;;
  signup)   printf '%s\n' '{"account_id":"acc_new"}' ;;
  delete)   printf 'deleted %s\n' "$2" ;;
  *) printf 'fake-tessera: unknown command: %s\n' "$*" >&2; exit 2 ;;
esac
