// Extracted from Fei-Craft/DS-Bot d104d9ca18d69a35460f14e15dff4d553181433a,
// ds-bot/src/host/roster.js. Copyright 2026 Fei2411 and the DS Bot contributors.
// SPDX-License-Identifier: Apache-2.0

const OWN_RULES = 'Where your instructions say otherwise, follow them.'

// The ordinary owner-created Bot branches of buildBot. Other kinds of Bot
// have their own entry points and inputs in the upstream roster.
/** @param {string | undefined} brief @param {string | undefined} language */
export function ownerKickoff(brief, language) {
  const kickoff = brief
    ? `The user just created you and sent this first message:\n\n${brief}\n\nIntroduce yourself in one short line, then help with it.`
    : 'The user just created you. Greet the user in one short message, then ask in one short question what you should focus on.'
  const opener = `${kickoff}\n${OWN_RULES}`
  return language ? `${opener}\nWrite in ${language}.` : opener
}
