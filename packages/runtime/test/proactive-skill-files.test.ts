import { expect, it } from 'vitest';
import { TOOL_PERMISSIONS } from '@waldo/contracts';
import { CURATED_SKILLS } from '../src/skills/curated-owner';
import { TOOL_RECORDS } from '../src/tools/records';

// The proactive skills are reviewed procedures over tools that already exist: each tool they name is one an owner turn
// can reach, and every owner turn, chat or machine, can load the skill. Naming a tool grants it to nobody.
const PROACTIVE = ['intention-to-plan', 'relationship-upkeep', 'overload-day', 'renewals-and-bills', 'recovery-day'];

it.each(PROACTIVE)('%s names only existing owner-turn tools and loads in owner turns, chat or machine', (name) => {
  const skill = CURATED_SKILLS.find((entry) => entry.name === name);
  expect(skill, name).toBeDefined();
  for (const tool of skill!.required_tools) {
    expect(Object.keys(TOOL_RECORDS), tool).toContain(tool);
    expect(TOOL_PERMISSIONS.user_message, tool).toContain(tool);
  }
  expect(skill!.trigger_types).toEqual(['user_message']);
});

it('day-shaping is listed only while CALENDAR_COVERAGE or FREE_WINDOW_OFFERS is on and names only owner-turn tools; the health protocols are listed on every run', async () => {
  const { curatedSkills } = await import('../src/skills/curated-owner');
  expect(CURATED_SKILLS.some(entry => entry.name === 'day-shaping')).toBe(false);
  expect(curatedSkills().some(entry => entry.name === 'day-shaping')).toBe(false);
  const skill = curatedSkills(true).find(entry => entry.name === 'day-shaping');
  expect(skill).toBeDefined();
  for (const catalog of [CURATED_SKILLS, curatedSkills(), curatedSkills(true)]) expect(catalog.some(entry => entry.name === 'health-protocols')).toBe(true);
  for (const tool of skill!.required_tools) expect(TOOL_PERMISSIONS.user_message, tool).toContain(tool);
});
