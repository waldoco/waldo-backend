import { describe, expect, it } from 'vitest';
import { toolNameSchema } from '@waldo/contracts';
import { inventoryOf, runSources } from '../src/tasks/run-inventory';

// The run's map of what exists: a source shows only while a tool that reads it is offered and eligible, and while its own
// local consent holds; a cheap count rides along, and a source that counts none is left out.
const offered = (...names: string[]) => names.map(name => ({ name }));
const notConnected = (name: string) => ({ name, eligible: () => ({ ok: false as const, reason: 'not_connected' as const, connect: { status: 'auth_required' as const, service: 'google' as const, reason: 'not_connected' as const, feature: 'drive' as const } }) });
const sources = (over: Partial<Parameters<typeof runSources>[0]> = {}) => runSources({ lookup: () => true, findings: () => 3, google: async () => true, ...over });

describe('the run inventory', () => {
  it('names every offered source with the tools that read it, and a count where one is cheap', async () => {
    const lines = await inventoryOf(offered('read_drive', 'list_owner_findings', 'read_import', 'search_mcp_tools', 'get_device_context', 'get_weather', 'get_screen_time', 'search_contacts'), sources());
    expect(lines.map(line => [line.read_with, line.count])).toEqual([
      ['read_drive', null], ['list_owner_findings', 3], ['read_import', null], ['search_mcp_tools', null],
      ['get_device_context or get_weather', null], ['get_screen_time', null], ['search_contacts', null],
    ]);
  });

  it('leaves out a source whose tools are not offered or not connected, and a tool with no handler', async () => {
    const lines = await inventoryOf([notConnected('read_drive'), ...offered('search_contacts')], sources());
    expect(lines.map(line => line.read_with)).toEqual(['search_contacts']);
  });

  it('shows contacts only with a Google account connected, and leaves a source out when its check throws', async () => {
    expect(await inventoryOf(offered('search_contacts'), sources({ google: async () => false }))).toEqual([]);
    expect(await inventoryOf(offered('search_contacts'), sources({ google: async () => { throw new Error('down'); } }))).toEqual([]);
  });

  it('shows look-up findings only under the look-up consent, and not while there are none', async () => {
    expect(await inventoryOf(offered('list_owner_findings'), sources({ lookup: () => false }))).toEqual([]);
    expect(await inventoryOf(offered('list_owner_findings'), sources({ findings: () => 0 }))).toEqual([]);
  });

  it('keeps a tool whose eligibility check throws, as the turn does, and a count that throws reads as no count', async () => {
    const lines = await inventoryOf([{ name: 'read_drive', eligible: () => { throw new Error('down'); } }, ...offered('list_owner_findings')], sources({ findings: () => { throw new Error('down'); } }));
    expect(lines.map(line => [line.read_with, line.count])).toEqual([['read_drive', null], ['list_owner_findings', null]]);
  });

  it('lists the phones\' next alarm and bedtime only where device signals are on and a plan is kept while health is shared', async () => {
    const line = (count: number) => sources({ sleepPlans: () => count });
    expect(await inventoryOf(offered('get_device_context'), line(2))).toEqual(expect.arrayContaining([{ what: "the phone's next alarm and bedtime, while the owner shares health", count: 2, read_with: 'get_device_context' }]));
    // None kept, or health not shared (the store answers none then): no line.
    expect((await inventoryOf(offered('get_device_context'), line(0))).map(row => row.what)).not.toContain("the phone's next alarm and bedtime, while the owner shares health");
    expect((await inventoryOf(offered('get_device_context'), sources())).map(row => row.what)).not.toContain("the phone's next alarm and bedtime, while the owner shares health");
  });

  it('names only tools in the catalogue', () => {
    const tools = new Set<string>(toolNameSchema.options);
    expect(sources().flatMap(source => source.tools).filter(name => !tools.has(name))).toEqual([]);
  });

  it('names the owner\'s history, people, phone days, files, orders, tasks and skills when their tools are offered', async () => {
    const lines = await inventoryOf(offered('read_mail_attachment', 'search_history', 'search_episodes', 'whats_new_since', 'person_view', 'device_day', 'workspace_list', 'list_artifacts', 'list_standing_orders', 'check_task', 'memory_files', 'skills_list', 'get_tasks'), sources());
    expect(lines.map(line => line.read_with)).toEqual([
      'read_mail_attachment', 'search_history or search_episodes', 'whats_new_since', 'person_view', 'device_day',
      'workspace_list or list_artifacts', 'list_standing_orders', 'check_task', 'memory_files', 'skills_list', 'get_tasks',
    ]);
  });

  it('names health history, logs and medicines only while the owner lets Waldo use their health', async () => {
    const health = offered('query_health', 'get_health_baselines', 'list_health_logs', 'list_medications');
    expect((await inventoryOf(health, sources({ health: () => true }))).map(line => line.read_with)).toEqual(['query_health or get_health_baselines', 'list_health_logs', 'list_medications']);
    expect(await inventoryOf(health, sources({ health: () => false }))).toEqual([]);
    expect(await inventoryOf(health, sources())).toEqual([]);
  });

  it('names the approval cards still waiting on the owner while some wait, and none otherwise', async () => {
    expect((await inventoryOf(offered('raise_approval'), sources({ approvals: () => 2 })))).toEqual([{ what: expect.stringContaining('approval cards'), count: 2, read_with: 'raise_approval' }]);
    expect(await inventoryOf(offered('raise_approval'), sources({ approvals: () => 0 }))).toEqual([]);
    expect(await inventoryOf(offered('raise_approval'), sources())).toEqual([]);
  });
});
