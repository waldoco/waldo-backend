// The ceiling on the tool definitions the model sees each round, in estimated tokens (bytes / 4), on either provider's wire.
// It guards spend and creep, not reach: deferred tools still load when a turn needs them. Set about 3% above the largest
// measured round (6,121, the tapback round on OpenAI), so the tools Waldo uses unprompted stay core and anything else that
// grows the round has to be a decision. flag_stranger_content is core, in every round: its definition adds 650 bytes
// (163 tokens est) on OpenAI's wire, and the ceiling rises by exactly that. get_health names the 47 kinds of health revision 22 in
// its signal list, 332 tokens est on OpenAI's wire, and query_health names them once on metric, 69 more; the ceiling rises by those
// and a small margin. write_home_card is offered in full (a run is never told Home exists otherwise): 532 bytes, 133 tokens est.
// Health revision 24 names every number WHOOP gives in get_health (19 reads) and its 8 stored kinds in query_health: 70 more.
// One catalogue for every owner: browse_page and read_mcp_tool are core in every round, configured or not (a call where they
// are not set up is refused), so every owner's round is the same bytes and shares one cache: 780 more, measured.
// One head for the owner's chat and the runs Waldo starts: the chat holds the runs' end_run, search_episodes and close_loop
// (refused where they do not apply), so both read one cached prefix: 9,188 on OpenAI's wire, measured, and the ceiling rises
// to about 3% above it.
export const TOOL_DEFINITION_BUDGET_TOKENS = 6_300 + 163 + 400 + 100 + 133 + 70 + 780 + 1_520;
