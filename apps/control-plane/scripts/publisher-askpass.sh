#!/bin/sh
case "$1" in
  *sername*) printf '%s' 'x-access-token' ;;
  *) printf '%s' "${AAC_PUBLISHER_TOKEN:-}" ;;
esac
