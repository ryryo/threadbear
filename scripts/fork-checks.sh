# Fork-only checks sourced by check.sh. Keeping them out of check.sh leaves
# the upstream check script small when a release bring-in changes it.

if needed '^scripts/fork-checks\.sh$|^runner/src/bots/profile-panel/|^scripts/build-bot-profile-panel\.mjs$|^package-lock\.json$'; then
  step "bot profile assets" "$ROOT" node scripts/build-bot-profile-panel.mjs --check
else
  skip "bot profile assets" "no bundled profile sources changed"
fi
if needed '^scripts/fork-checks\.sh$|^runner/src/bots/profile-panel/|^third_party/dsbot/baseline/|^scripts/build-bot-create-panel\.mjs$|^package-lock\.json$'; then
  step "bot creation assets" "$ROOT" node scripts/build-bot-create-panel.mjs --check
else
  skip "bot creation assets" "no bundled creation sources changed"
fi
if needed '^scripts/fork-checks\.sh$|^desktop/|^shared/i18n/|^scripts/i18n'; then
  step "localization" "$ROOT" node scripts/i18n-check.ts
  step "localization tests" "$ROOT" node --test scripts/i18n.test.ts
else
  skip "localization" "no desktop or translation files changed"
fi
