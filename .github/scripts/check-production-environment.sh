#!/usr/bin/env bash
# Fails unless the GitHub "production" environment still has the protection
# that makes every production deploy wait for a person: required reviewers,
# no admin bypass, and exactly one deployment branch rule, master.
#
# Run by promote-production.yml in the verify job and again in the deploy job
# before anything else, on every attempt (a re-run of only the deploy job does
# not reuse the first check). The deploy job runs the copy from the workflow's
# own commit, never one from the commit being promoted.
#
# Needs GH_TOKEN and GITHUB_REPOSITORY. Reads only.
set -euo pipefail

setup="docs/runbook.md#one-time-setup"
fail() {
  echo "::error::$1"
  exit 1
}

env_json="$(gh api "repos/${GITHUB_REPOSITORY}/environments/production")" ||
  fail "Could not read the production environment. It must exist with its protection rules: $setup"

reviewers="$(jq '[.protection_rules[]? | select(.type == "required_reviewers") | .reviewers[]?] | length' <<<"$env_json")"
[ "$reviewers" -gt 0 ] || fail "The production environment has no required reviewers: $setup"

[ "$(jq -r '.can_admins_bypass' <<<"$env_json")" = "false" ] ||
  fail "Admins can bypass the production approval. Turn off \"Allow administrators to bypass\": $setup"

jq -e '.deployment_branch_policy.custom_branch_policies == true and .deployment_branch_policy.protected_branches == false' \
  <<<"$env_json" >/dev/null ||
  fail "The production environment must deploy from selected branches only: $setup"

branches_json="$(gh api "repos/${GITHUB_REPOSITORY}/environments/production/deployment-branch-policies")" ||
  fail "Could not read the production deployment branch policies. Try again later."
jq -e '[.branch_policies[] | {name, type: (.type // "branch")}] == [{"name": "master", "type": "branch"}]' \
  <<<"$branches_json" >/dev/null ||
  fail "The production environment must allow exactly one branch, master (no patterns, no tags): $setup"

echo "Production environment protection: required reviewers, no admin bypass, master only."
