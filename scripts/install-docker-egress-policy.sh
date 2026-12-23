#!/bin/sh
set -eu

if [ "$(id -u)" -ne 0 ]; then
  echo "Run this script as root on the Docker host." >&2
  exit 1
fi

ipv4_subnet=${CLIPKEEP_DOCKER_IPV4_SUBNET:-}
ipv6_subnet=${CLIPKEEP_DOCKER_IPV6_SUBNET:-}
extra_ipv4=${CLIPKEEP_DOCKER_EXTRA_IPV4_CIDRS:-}
extra_ipv6=${CLIPKEEP_DOCKER_EXTRA_IPV6_CIDRS:-}
case "$ipv4_subnet" in
  */*) ;;
  *) echo "Set CLIPKEEP_DOCKER_IPV4_SUBNET to the dedicated Docker subnet." >&2; exit 1 ;;
esac
case "$ipv4_subnet" in
  *[!0-9./]*) echo "Invalid IPv4 subnet." >&2; exit 1 ;;
esac
case "$ipv6_subnet" in
  */*) ;;
  *) echo "Set CLIPKEEP_DOCKER_IPV6_SUBNET to the dedicated Docker subnet." >&2; exit 1 ;;
esac
case "$ipv6_subnet" in
  *[!0-9a-fA-F:/]*) echo "Invalid IPv6 subnet." >&2; exit 1 ;;
esac

for tool in iptables ip6tables; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "Required host firewall tool not found: $tool" >&2
    exit 1
  fi
done

if ! ip6tables -w -S DOCKER-USER >/dev/null 2>&1; then
  echo "IPv6 Docker-USER firewall chain is unavailable; refusing to install a partial policy." >&2
  exit 1
fi
if ! iptables -w -S DOCKER-USER >/dev/null 2>&1; then
  echo "IPv4 Docker-USER firewall chain is unavailable; refusing to install a partial policy." >&2
  exit 1
fi
if ! iptables -w -S INPUT >/dev/null 2>&1 || ! ip6tables -w -S INPUT >/dev/null 2>&1; then
  echo "Host input firewall chains are unavailable; refusing to install a partial policy." >&2
  exit 1
fi

egress_chain=CLIPKEEP-DOCKER-EGRESS
host_chain=CLIPKEEP-DOCKER-HOST

validate_extra_destinations() {
  family=$1
  destinations=$2
  printf '%s\n' "$destinations" | tr ',' '\n' | while IFS= read -r destination; do
    [ -n "$destination" ] || continue
    case "$family" in
      ipv4) case "$destination" in *[!0-9./]*) echo "Invalid extra IPv4 destination." >&2; exit 1 ;; esac ;;
      ipv6) case "$destination" in *[!0-9a-fA-F:/]*) echo "Invalid extra IPv6 destination." >&2; exit 1 ;; esac ;;
    esac
  done
}

validate_extra_destinations ipv4 "$extra_ipv4"
validate_extra_destinations ipv6 "$extra_ipv6"

add_drop_rule() {
  tool=$1
  chain_name=$2
  destination=$3
  if ! "$tool" -w -C "$chain_name" -d "$destination" -j DROP 2>/dev/null; then
    "$tool" -w -I "$chain_name" 1 -d "$destination" -j DROP
  fi
}

add_extra_destinations() {
  tool=$1
  destinations=$2
  for chain_name in "$egress_chain" "$host_chain"; do
    printf '%s\n' "$destinations" | tr ',' '\n' | while IFS= read -r destination; do
      [ -n "$destination" ] || continue
      add_drop_rule "$tool" "$chain_name" "$destination"
    done
  done
}

configure_family() {
  tool=$1
  shift

  "$tool" -w -N "$egress_chain" 2>/dev/null || true
  "$tool" -w -N "$host_chain" 2>/dev/null || true
  while [ "$#" -gt 0 ]; do
    destination=$1
    shift
    add_drop_rule "$tool" "$egress_chain" "$destination"
    add_drop_rule "$tool" "$host_chain" "$destination"
  done
}

finalize_family() {
  tool=$1
  source_subnet=$2
  for chain_name in "$egress_chain" "$host_chain"; do
    if ! "$tool" -w -C "$chain_name" -j RETURN 2>/dev/null; then
      "$tool" -w -A "$chain_name" -j RETURN
    fi
  done
  if ! "$tool" -w -C DOCKER-USER -s "$source_subnet" -j "$egress_chain" 2>/dev/null; then
    "$tool" -w -I DOCKER-USER -s "$source_subnet" -j "$egress_chain"
  fi
  if ! "$tool" -w -C INPUT -s "$source_subnet" -j "$host_chain" 2>/dev/null; then
    "$tool" -w -I INPUT -s "$source_subnet" -j "$host_chain"
  fi
}

configure_family ip6tables \
  ::/96 \
  ::1/128 \
  ::ffff:0:0/96 \
  64:ff9b::/96 \
  64:ff9b:1::/48 \
  100::/64 \
  2001::/23 \
  2001:db8::/32 \
  2002::/16 \
  fc00::/7 \
  fe80::/10 \
  fec0::/10 \
  ff00::/8

add_extra_destinations ip6tables "$extra_ipv6"
finalize_family ip6tables "$ipv6_subnet"

configure_family iptables \
  0.0.0.0/8 \
  10.0.0.0/8 \
  100.64.0.0/10 \
  127.0.0.0/8 \
  168.63.129.16/32 \
  169.254.0.0/16 \
  172.16.0.0/12 \
  192.0.0.0/24 \
  192.0.2.0/24 \
  192.88.99.0/24 \
  192.168.0.0/16 \
  198.18.0.0/15 \
  198.51.100.0/24 \
  203.0.113.0/24 \
  224.0.0.0/4 \
  240.0.0.0/4

add_extra_destinations iptables "$extra_ipv4"
finalize_family iptables "$ipv4_subnet"

echo "Docker egress policy installed for $ipv4_subnet and $ipv6_subnet."
