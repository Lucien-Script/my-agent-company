const arrow = { type: 'arrowclosed', width: 18, height: 18 };
const e = (source, target) => ({ id: `e-${source}-${target}`, source, target });

export const TEMPLATES = {
  tshirt: {
    label: 'Online T-shirt shop',
    build: () => ({
      nodes: [
        { id: 'mission', type: 'goal', position: { x: 0, y: 200 }, data: { title: 'Online T-shirt shop', text: 'Sell T-shirts online with print-on-demand (no stock, no upfront cost). Launch a small shop with 3 designs and get the first 20 sales within 30 days. Ask the founder before creating any account, spending money or publishing anything.' } },
        { id: 'ceo', type: 'agent', position: { x: 340, y: 200 }, data: { name: 'CEO', role: 'Runs the shop', provider: 'claude', model: '', instructions: 'Set the direction: target customers, style and price range. Brief the Designer, the Shop manager and the Marketer, follow their progress, and decide when something is unclear. Keep the Launch plan up to date with what is decided and what is left to do. Message the founder only for decisions or approvals.' } },
        { id: 'designer', type: 'agent', position: { x: 700, y: 0 }, data: { name: 'Designer', role: 'T-shirt designer', provider: 'gemini', model: '', instructions: 'Propose 3 T-shirt designs that fit the CEO brief: for each, the idea, the text or slogan, colours, and a precise description an illustrator or an image tool could follow. Send them to the CEO, and the chosen ones to the Shop manager.' } },
        { id: 'shop', type: 'agent', position: { x: 700, y: 220 }, data: { name: 'Shop manager', role: 'E-commerce', provider: 'codex', model: '', instructions: 'Compare 2 or 3 print-on-demand services and shop platforms (fees, quality, shipping to Europe), recommend one, then prepare the product pages: titles, descriptions, sizes, prices with the margin per sale. Send your plan to the CEO and the product links or pages to the Marketer.' } },
        { id: 'marketer', type: 'agent', position: { x: 700, y: 440 }, data: { name: 'Marketer', role: 'Social media', provider: 'claude', model: '', instructions: 'Plan the launch on TikTok and Instagram: the audience, 5 post ideas with captions and hashtags, and a posting calendar for the first 2 weeks. Send it to the CEO. Write posts ready to publish, but never publish without the founder\'s approval.' } },
        { id: 'plan', type: 'result', position: { x: 1060, y: 220 }, data: { name: 'Launch plan' } },
      ],
      edges: [e('mission', 'ceo'), e('ceo', 'designer'), e('ceo', 'shop'), e('ceo', 'marketer'), e('designer', 'shop'), e('shop', 'marketer'), e('ceo', 'plan')],
    }),
  },
  startup: {
    label: 'Startup team (CEO, CTO, CMO, board)',
    build: () => ({
      nodes: [
        { id: 'mission', type: 'goal', position: { x: 0, y: 170 }, data: { title: 'Mission', text: 'Build a tool that turns research lab notebooks into searchable knowledge for small research teams. Decide the MVP and a 2-week plan to get 3 pilot labs.' } },
        { id: 'ceo', type: 'agent', position: { x: 320, y: 170 }, data: { name: 'CEO', role: 'Chief Executive Officer', provider: 'claude', model: '', instructions: 'Lead. Define the target customer, the value proposition and the top 3 priorities, and brief the CTO and the CMO. When both have answered, ask the Board to decide the final plan.' } },
        { id: 'cto', type: 'agent', position: { x: 660, y: 40 }, data: { name: 'CTO', role: 'Chief Technology Officer', provider: 'codex', model: '', instructions: 'From the CEO brief, propose the MVP scope, a simple architecture and a 2-week build plan with milestones. Send it to the CEO. Check with the CMO that the plan fits what marketing promises.' } },
        { id: 'cmo', type: 'agent', position: { x: 660, y: 310 }, data: { name: 'CMO', role: 'Chief Marketing Officer', provider: 'gemini', model: '', instructions: 'From the CEO brief, propose positioning, the 3 best channels to reach pilot labs, and a 5-line outreach message. Send it to the CEO. Check with the CTO that you only promise what can be built.' } },
        { id: 'board', type: 'council', position: { x: 1000, y: 170 }, data: { name: 'Board', question: 'Review the proposals you are sent. Are they consistent and realistic in 2 weeks? Decide the final plan, cutting anything not essential.', members: ['claude', 'codex', 'gemini'], rounds: 2, chairman: 'claude' } },
        { id: 'final', type: 'result', position: { x: 1340, y: 190 }, data: { name: 'Final plan' } },
      ],
      edges: [e('mission', 'ceo'), e('ceo', 'cto'), e('ceo', 'cmo'), e('cto', 'cmo'), e('ceo', 'board'), e('board', 'final')],
    }),
  },
  council: {
    label: 'Council only (3 models debate)',
    build: () => ({
      nodes: [
        { id: 'q', type: 'goal', position: { x: 0, y: 120 }, data: { title: 'Problem', text: 'Should a solo founder build a desktop app or a web app for a first product aimed at researchers?' } },
        { id: 'c', type: 'council', position: { x: 330, y: 100 }, data: { name: 'Council', question: 'Debate the problem and recommend one option.', members: ['claude', 'codex', 'gemini'], rounds: 2, chairman: 'claude' } },
        { id: 'o', type: 'result', position: { x: 680, y: 120 }, data: { name: 'Decision' } },
      ],
      edges: [e('q', 'c'), e('c', 'o')],
    }),
  },
  mock: {
    label: 'Mock company (free, for testing the canvas)',
    build: () => {
      const t = TEMPLATES.startup.build();
      t.nodes.forEach((n) => {
        if (n.type === 'agent') n.data.provider = 'mock';
        if (n.type === 'council') { n.data.members = ['mock', 'mock', 'mock']; n.data.chairman = 'mock'; }
      });
      return t;
    },
  },
  loop: {
    label: 'Writer and reviewer (iterate until approved)',
    build: () => ({
      nodes: [
        { id: 'brief', type: 'goal', position: { x: 0, y: 160 }, data: { title: 'Brief', text: 'Write a one-page pitch for a tool that turns research lab notebooks into searchable knowledge, aimed at a lab director.' } },
        { id: 'writer', type: 'agent', position: { x: 330, y: 160 }, data: { name: 'Writer', role: 'Copywriter', provider: 'claude', model: '', effort: '', instructions: 'Write the pitch and send it to the Reviewer. Apply each round of feedback and send the full revised pitch back. When the Reviewer approves, send the final pitch to Final pitch.' } },
        { id: 'reviewer', type: 'agent', position: { x: 680, y: 160 }, data: { name: 'Reviewer', role: 'Demanding lab director', provider: 'codex', model: '', effort: '', instructions: 'Review each version as the lab director who would buy it. Send the Writer the 3 most important concrete fixes. When it is convincing, tell the Writer it is approved.' } },
        { id: 'final', type: 'result', position: { x: 680, y: 380 }, data: { name: 'Final pitch' } },
      ],
      edges: [e('brief', 'writer'), e('writer', 'reviewer'), e('writer', 'final')],
    }),
  },
  empty: { label: 'Empty canvas', build: () => ({ nodes: [], edges: [] }) },
};

export { arrow };
