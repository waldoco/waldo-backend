import { describe, expect, it } from 'vitest';
import { LLM_TOOLS_MAX, toolNameSchema, type LLMTool } from '@waldo/contracts';
import { OUTSIDE_TEXT_JOB_TOOLS } from '../src/channels/check-back';
import { LOOK_BACK_DIRECT } from '../src/channels/scheduled-run';
import { HEALTH_READ_TOOLS, PHONE_TOOLS } from '../src/tools/loaded';
import { FIND_TOOLS, USE_TOOL, harnessToolLoader } from '../src/tools/loader';
import { offeredPlacement } from '../src/tools/records';

// The request carries the tools the loader offers: the core tools, the run's direct tools and find_tools with use_tool.
// Everything else in the catalogue is named in the system text and loaded on demand, so the catalogue can grow past the
// provider's cap (LLM_TOOLS_MAX, which every request is validated against) without failing a single turn. This measures
// what is sent, for the widest run: every tool in the catalogue, with every direct list a run can carry at once.
const definition = (name: string): LLMTool => ({ name, description: `The ${name} tool.`, parameters: { type: 'object' } });
const CATALOGUE = toolNameSchema.options.map(definition);
// A job's own direct tools are a handful of card and memory tools; these stand in for the widest such list.
const JOB_DIRECT = ['offer_replies', 'propose_action', 'propose_calendar_change', 'propose_calendar_plan', 'remember'];
const WIDEST_DIRECT = new Set<string>([...JOB_DIRECT, ...LOOK_BACK_DIRECT, ...OUTSIDE_TEXT_JOB_TOOLS, ...PHONE_TOOLS, ...HEALTH_READ_TOOLS]);

describe('the tools a request sends fit the provider cap', () => {
  it('sends the core and direct tools plus find_tools and use_tool, within LLM_TOOLS_MAX', () => {
    const offered = harnessToolLoader(CATALOGUE, WIDEST_DIRECT).offered.map((tool) => tool.name);
    expect(offered).toEqual(expect.arrayContaining([FIND_TOOLS, USE_TOOL, ...WIDEST_DIRECT]));
    expect(offered.length).toBeLessThanOrEqual(LLM_TOOLS_MAX);
    expect(offered.length).toBeLessThan(CATALOGUE.length);
  });

  it('sends no deferred tool: what grows the catalogue never grows the request', () => {
    const offered = harnessToolLoader(CATALOGUE, WIDEST_DIRECT).offered.map((tool) => tool.name);
    const upFront = CATALOGUE.map((tool) => tool.name).filter((name) => WIDEST_DIRECT.has(name) || offeredPlacement(name) === 'core');
    expect(offered.sort()).toEqual([...upFront, FIND_TOOLS, USE_TOOL].sort());
  });
});
