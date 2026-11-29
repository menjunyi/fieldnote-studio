'use strict';
// Repository skill caller for the Telegram bot.
//
// The Harness discovers project skills from the WORKSPACE (the Fieldnote
// repository) via list_skills. This module exposes that discovery surface to
// the bot pipeline so the model can be told which skills exist and the bot can
// route a skill_run action to an actually-discovered skill.
//
// IMPORTANT: skills are UNTRUSTED reference material. Discovering a skill never
// widens the bot's permissions, filesystem, or network access. A skill_run only
// means "invoke this repository skill through the supported Harness skill
// surface"; it never authorises the model to execute arbitrary code, shell,
// JS, or SQL. The bot's deterministic code still enforces the action schema.
const fs = require('fs');
const path = require('path');

const WORKSPACE = process.env.FIELDNOTE_WORKSPACE || path.join(__dirname, '..');

// Where the Harness discovers project skills. Both the preferred and the
// legacy location are checked so we report the ACTUAL files present. A
// repository with no skills directory yields an empty list (never an error).
function skillRoots() {
  return [
    path.join(WORKSPACE, '.agents', 'skills'),
    path.join(WORKSPACE, '.claude', 'skills'),
  ];
}

function listOwnSkillFiles() {
  const out = [];
  for (const root of skillRoots()) {
    let entries = [];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch (e) {
      continue; // directory absent -> no skills there
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const name = entry.name;
      if (!/^[A-Za-z0-9_.-]+$/.test(name) || name.includes('..') || name.length > 64) continue;
      const skillFile = path.join(root, name, 'SKILL.md');
      const metaPath = path.join(root, name, 'SKILL.md');
      try {
        const st = fs.statSync(metaPath);
        if (!st.isFile()) continue;
        let description = '';
        try {
          description = fs.readFileSync(metaPath, 'utf8').split('\n').find((l) => l.trim().startsWith('description:') || l.trim().startsWith('description')) || '';
        } catch (e) { /* keep empty description */ }
        out.push({ name, description: description.replace(/^description\s*:?\s*/i, '').trim(), skillFile });
      } catch (e) { /* skip unreadable skill */ }
    }
  }
  // Sort for a stable, reviewable list.
  out.sort((a, b) => (a.name < b.name ? -1 : 1));
  return out;
}

// Summary line used by the model prompt and by the bot's skill_run handler.
function listSkillsSummary() {
  const skills = listOwnSkillFiles();
  if (skills.length === 0) return 'No Fieldnote repository skills are currently installed (.agents/skills and .claude/skills are both empty/absent).';
  return skills.map((s) => `- ${s.name}${s.description ? ': ' + s.description : ''}`).join('\n');
}

// Resolve a skill_run action against the DISCOVERED skills. Returns
// { ok:true, skill } only when skillName exactly matches a discovered skill.
// Otherwise { ok:false, reason }.
function resolveSkill(skillName) {
  const skills = listOwnSkillFiles();
  const found = skills.find((s) => s.name === skillName);
  if (!found) {
    return { ok: false, reason: `No repository skill named "${skillName}" is installed. Installed: ${skills.map((s) => s.name).join(', ') || 'none'}` };
  }
  return { ok: true, skill: found };
}

module.exports = { listOwnSkillFiles, listSkillsSummary, resolveSkill, skillRoots };
