#!/usr/bin/env bash
# AUTO-CONTACT-ALT-01-C-02-B-02: dedicated PostgreSQL access and ORCH ports, T-U01-T-U03 then T-I01-T-I04.
# Disposable private-socket PostgreSQL 16 only (port 55432, no TCP). Synthetic data, no URL, password or provider.
#   ALT02B_VALIDATION_AUTHORIZED=yes ORCH_LOG_DIR=<existing empty directory outside the worktree> bash <this file>
set -euo pipefail
umask 077
: "${ALT02B_VALIDATION_AUTHORIZED:?Set only for an authorized validation mission}"
[[ "$ALT02B_VALIDATION_AUTHORIZED" = yes ]] || exit 1
: "${ORCH_LOG_DIR:?Use an existing directory outside the worktree}"
# The whole run happens in a minimal environment built from an allow-list: no inherited secret or connection target.
if [[ ${1:-} != --clean-env ]]; then
  found=$(command -v node) || { echo "FAIL required local tool missing: node"; exit 1; }
  [[ $found = /* ]] || { echo "FAIL tool is not an absolute path: node"; exit 1; }
  node_dir=$(dirname "$found")
  ENV_HOME=$(mktemp -d /private/tmp/norixo-alt02b-env.XXXXXXXX)
  trap 'case "$ENV_HOME" in /private/tmp/norixo-alt02b-env.*) rm -rf "$ENV_HOME";; esac' EXIT
  rc=0
  /usr/bin/env -i PATH="$node_dir:/usr/local/opt/postgresql@16/bin:/usr/bin:/bin:/usr/sbin:/sbin" \
    HOME="$ENV_HOME" TMPDIR="$ENV_HOME" LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8 \
    ALT02B_VALIDATION_AUTHORIZED="$ALT02B_VALIDATION_AUTHORIZED" ORCH_LOG_DIR="$ORCH_LOG_DIR" \
    /bin/bash "$0" --clean-env || rc=$?
  exit "$rc"
fi
# The argument alone proves nothing: verify the environment itself (names only, values are never printed).
allowed=' PATH HOME TMPDIR LANG LC_ALL ALT02B_VALIDATION_AUTHORIZED ORCH_LOG_DIR PWD OLDPWD SHLVL _ '
for name in $(compgen -e); do
  [[ $allowed = *" $name "* ]] || { echo "FAIL variable outside the allow-list: $name"; exit 1; }
done
[[ $HOME = /private/tmp/norixo-alt02b-env.* && $TMPDIR = "$HOME" ]] || { echo "FAIL private HOME/TMPDIR required"; exit 1; }
HERE=$(cd "$(dirname "$0")" && pwd -P)
REPO=$(cd "$HERE/.." && pwd -P)
LOG_BASE=$(cd "$ORCH_LOG_DIR" && pwd -P)
case "$LOG_BASE/" in "$REPO"/*) echo "FAIL ORCH_LOG_DIR must be outside the worktree"; exit 1;; esac
# Created here: a previous run's evidence is never overwritten.
mkdir "$LOG_BASE/unit" "$LOG_BASE/integration"
cd "$REPO"
"$REPO/node_modules/.bin/tsx" scripts/backlink-auto-contact-postgres-ports.test.ts unit 2>&1 | tee "$LOG_BASE/unit/unit.log"
grep -q '^ALT02B unit validation completed: 3/3$' "$LOG_BASE/unit/unit.log" || { echo "FAIL unit validation incomplete"; exit 1; }

export ORCH_LOG_DIR="$LOG_BASE/integration"
ALT02B_DONE=no
# Real automation migrations, contact/decision/evaluator/writer/orchestration/lifecycle migrations and fixtures; the
# setup creates the disposable instance and its scoped cleanup.
source "$HERE/backlink-auto-contact-orchestrator-postgres-setup.sh"
# Keep the real exit status; an incomplete run can never exit 0. cleanup() removes only this run's TASK_DIR.
alt02b_exit() {
  local rc=$?
  trap - EXIT
  set +e
  cleanup
  if [[ $rc -eq 0 && $ALT02B_DONE != yes ]]; then rc=1; fi
  echo "ALT02B harness exit=$rc"
  exit "$rc"
}
trap alt02b_exit EXIT
version=$(q 'show server_version_num')
[[ $version =~ ^16[0-9]{4}$ ]] || die "PostgreSQL major 16 required, got $version"
[[ $(q 'show data_directory') = "$TASK_DIR/data" && $(q 'show unix_socket_directories') = "$TASK_DIR/socket" ]] || die "unexpected instance"
[[ $(q 'show port') = 55432 && -z $(q 'show listen_addresses') && -z $(q 'select inet_server_addr()') ]] || die "instance must be a private socket without TCP"
echo "PASS effective target: PostgreSQL $version, private socket $TASK_DIR/socket, port 55432, no TCP"
# Effective ORCH functions: the same additive migrations as the validated shared-context harness, unchanged.
q 'alter table public.backlink_contacts add column last_verified_at timestamptz' >/dev/null
M 20260924000000_add_backlink_contact_mailbox_verifications.sql
M 20261203000000_add_canonical_mailbox_undeliverable_exclusion.sql
M 20261203100000_refine_auto_contact_resume_classification.sql
M 20261203200000_add_auto_contact_continuation.sql
q 'select public._backlink_auto_contact_continuation_assert_acl()' >/dev/null
echo "PASS migrations through 20261203200000 installed; ACL assertion green"
cd "$REPO"
ALT02B_SOCKET="$TASK_DIR/socket" "$REPO/node_modules/.bin/tsx" scripts/backlink-auto-contact-postgres-ports.test.ts integration 2>&1 | tee "$LOG_BASE/integration/integration.log"
grep -q '^ALT02B integration validation completed: 4/4$' "$LOG_BASE/integration/integration.log" || die "integration validation incomplete"
ALT02B_DONE=yes
echo "ALT-01-C-02-B-02 validation completed; evidence in $LOG_BASE"
