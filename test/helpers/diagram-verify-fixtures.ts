/**
 * Seeded defective SVGs (>=20), clean FP-trap SVGs (>=20), and >16 MP cap
 * fixtures for test/diagram-verify.test.ts.
 */

export interface SeededDefectFixture {
  name: string;
  svg: string;
  expectedCodes: string[];
}

export interface CleanTrapFixture {
  name: string;
  kind: 'svg' | 'mermaid';
  source: string;
}

export const SEEDED_DEFECTIVE_SVGS: SeededDefectFixture[] = [
  // 1-4: Out-of-viewBox strokes/shapes on all 4 sides
  {
    name: 'stroke-clipped-right',
    expectedCodes: ['out-of-viewbox', 'clipped-overflow'],
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 150" width="300" height="150"><rect x="20" y="40" width="100" height="50" fill="#eef" stroke="#333"/><path d="M120 65 L340 65" stroke="#111" stroke-width="4" fill="none"/></svg>',
  },
  {
    name: 'stroke-clipped-left',
    expectedCodes: ['out-of-viewbox', 'clipped-overflow'],
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 150" width="300" height="150"><path d="M-35 75 L150 75" stroke="#c00" stroke-width="4" fill="none"/><rect x="150" y="50" width="100" height="50" fill="#eef" stroke="#333"/></svg>',
  },
  {
    name: 'box-clipped-top',
    expectedCodes: ['out-of-viewbox', 'clipped-overflow'],
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 150" width="300" height="150"><rect x="80" y="-22" width="140" height="50" fill="#fde" stroke="#900" stroke-width="2"/><text x="150" y="10" text-anchor="middle" font-size="14">Top Box</text></svg>',
  },
  {
    name: 'box-clipped-bottom',
    expectedCodes: ['out-of-viewbox', 'clipped-overflow'],
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 150" width="300" height="150"><rect x="80" y="125" width="140" height="55" fill="#dfe" stroke="#060" stroke-width="2"/><text x="150" y="155" text-anchor="middle" font-size="14">Bottom Box</text></svg>',
  },
  // 5-6: Clipped SVG <marker> arrowheads outside viewBox (staged clip-release catches these!)
  {
    name: 'marker-arrowhead-clipped-right',
    expectedCodes: ['clipped-overflow', 'out-of-viewbox'],
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 260 120" width="260" height="120"><defs><marker id="arr1" viewBox="0 0 20 20" refX="0" refY="10" markerWidth="20" markerHeight="20" orient="auto"><path d="M0,0 L20,10 L0,20 z" fill="#111"/></marker></defs><rect x="20" y="35" width="90" height="50" fill="#eef" stroke="#333"/><path d="M110 60 L258 60" stroke="#111" stroke-width="3" marker-end="url(#arr1)" fill="none"/></svg>',
  },
  {
    name: 'marker-arrowhead-clipped-bottom',
    expectedCodes: ['clipped-overflow', 'out-of-viewbox'],
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 140" width="220" height="140"><defs><marker id="arr2" viewBox="0 0 20 20" refX="0" refY="10" markerWidth="20" markerHeight="20" orient="auto"><path d="M0,0 L20,10 L0,20 z" fill="#111"/></marker></defs><rect x="60" y="15" width="100" height="40" fill="#eef" stroke="#333"/><path d="M110 55 L110 138" stroke="#111" stroke-width="3" marker-end="url(#arr2)" fill="none"/></svg>',
  },
  // 7-8: Text clipped at viewBox edge
  {
    name: 'text-clipped-right-viewbox',
    expectedCodes: ['out-of-viewbox', 'clipped-overflow'],
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 100" width="220" height="100"><rect x="10" y="20" width="200" height="60" fill="#f8f9fa" stroke="#333"/><text x="120" y="55" font-family="Helvetica, Arial, sans-serif" font-size="18" fill="#111">SuperLongUnwrappedServiceLabel</text></svg>',
  },
  {
    name: 'text-clipped-left-viewbox',
    expectedCodes: ['out-of-viewbox', 'clipped-overflow'],
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 100" width="220" height="100"><text x="10" y="55" text-anchor="middle" font-family="Helvetica, Arial, sans-serif" font-size="18" fill="#111">LeftClippedLabelText</text></svg>',
  },
  // 9-10: Text clipped inside explicit clipPath (standalone and mixed decorative+text group)
  {
    name: 'text-clipped-by-clippath',
    expectedCodes: ['clipped-overflow'],
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 120" width="320" height="120"><defs><clipPath id="tight"><rect x="40" y="30" width="60" height="40"/></clipPath></defs><rect x="40" y="30" width="60" height="40" fill="#eef" stroke="#333"/><text x="46" y="56" clip-path="url(#tight)" font-family="Helvetica, Arial, sans-serif" font-size="16" fill="#111">AuthorizationGatewayService</text></svg>',
  },
  {
    name: 'text-clipped-inside-mixed-group-clippath',
    expectedCodes: ['clipped-overflow', 'text-overflow'],
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 140" width="360" height="140"><defs><linearGradient id="g1" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#e0e7ff"/><stop offset="100%" stop-color="#c7d2fe"/></linearGradient><clipPath id="cardClip"><rect x="40" y="30" width="90" height="50" rx="6"/></clipPath></defs><g clip-path="url(#cardClip)"><rect x="20" y="10" width="150" height="90" fill="url(#g1)"/><text x="48" y="60" font-family="Helvetica, Arial, sans-serif" font-size="15" fill="#111">DistributedPipelineWorker</text></g></svg>',
  },
  // 11-14: Text overflowing enclosing shape (general rect, Mermaid node, Excalidraw roughjs box, cluster title)
  {
    name: 'text-overflow-rect-centered',
    expectedCodes: ['text-overflow'],
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 140" width="400" height="140"><rect x="140" y="40" width="100" height="50" fill="#eef" stroke="#333"/><text x="190" y="70" text-anchor="middle" font-family="Helvetica, Arial, sans-serif" font-size="16" fill="#111">Extremely Wide Node Description</text></svg>',
  },
  {
    name: 'text-overflow-rect-left-aligned',
    expectedCodes: ['text-overflow'],
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 420 140" width="420" height="140"><rect x="40" y="40" width="90" height="50" fill="#eef" stroke="#333"/><text x="50" y="70" font-family="Helvetica, Arial, sans-serif" font-size="16" fill="#111">LeftAlignedOverflowingLabel</text></svg>',
  },
  {
    name: 'text-overflow-mermaid-node',
    expectedCodes: ['text-overflow'],
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 140" width="400" height="140"><g class="node" id="flowchart-A-0"><rect x="130" y="40" width="90" height="44" fill="#ececff" stroke="#9370db"/><text x="175" y="67" text-anchor="middle" font-family="Helvetica, Arial, sans-serif" font-size="15" fill="#333">MermaidNodeOverflowLabelText</text></g></svg>',
  },
  {
    name: 'text-overflow-excalidraw-box',
    expectedCodes: ['text-overflow'],
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 420 140" width="420" height="140"><!-- svg-source:excalidraw --><rect x="0" y="0" width="420" height="140" fill="#ffffff"/><g stroke-linecap="round" transform="translate(140 35) rotate(0 65 30)"><path d="M0 0 L130 0 L130 60 L0 60 Z" stroke="#1e1e1e" stroke-width="2" fill="none"/></g><g transform="translate(95 55)"><text x="110" y="18" text-anchor="middle" font-family="Helvetica, Arial, sans-serif" font-size="18" fill="#1e1e1e">ExcalidrawTextSpillsOutsideBox</text></g></svg>',
  },
  // 15: foreignObject overflow hidden clipping
  {
    name: 'foreignobject-text-overflow-hidden',
    expectedCodes: ['text-overflow'],
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 120" width="320" height="120"><rect x="40" y="30" width="80" height="40" fill="#eef" stroke="#333"/><foreignObject x="40" y="30" width="80" height="40"><div xmlns="http://www.w3.org/1999/xhtml" style="width:80px;height:40px;overflow:hidden;white-space:nowrap;font:16px Helvetica,Arial,sans-serif">ForeignObjectLongClippedTitle</div></foreignObject></svg>',
  },
  // 16-19: Sibling collisions (partial box overlap, identical stacked sibling boxes, Mermaid node collision, edgeLabel-node collision)
  {
    name: 'sibling-boxes-partial-collision',
    expectedCodes: ['sibling-collision'],
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 160" width="400" height="160"><g id="n1"><rect x="40" y="40" width="140" height="60" fill="#eef" stroke="#333"/><text x="110" y="75" text-anchor="middle" font-size="14">Auth</text></g><g id="n2"><rect x="130" y="55" width="140" height="60" fill="#efe" stroke="#333"/><text x="200" y="90" text-anchor="middle" font-size="14">Billing</text></g></svg>',
  },
  {
    name: 'sibling-boxes-identical-overlap',
    expectedCodes: ['sibling-collision'],
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 150" width="360" height="150"><g class="node" id="a"><rect x="100" y="40" width="140" height="50" fill="#eef" stroke="#333"/><text x="170" y="70" text-anchor="middle" font-size="14">Primary</text></g><g class="node" id="b"><rect x="100" y="40" width="140" height="50" fill="#fee" stroke="#333"/><text x="170" y="70" text-anchor="middle" font-size="14">Duplicate</text></g></svg>',
  },
  {
    name: 'mermaid-edgelabel-node-collision',
    expectedCodes: ['sibling-collision'],
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 150" width="400" height="150"><g class="node" id="nA"><rect x="40" y="40" width="120" height="50" fill="#ececff" stroke="#9370db"/><text x="100" y="70" text-anchor="middle" font-size="14">Worker</text></g><g class="edgeLabel"><rect x="110" y="50" width="80" height="24" fill="#eee"/><text x="150" y="66" text-anchor="middle" font-size="13">retry path</text></g></svg>',
  },
  {
    name: 'text-text-overlap',
    expectedCodes: ['sibling-collision'],
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 120" width="360" height="120"><text x="60" y="60" font-family="Helvetica, Arial, sans-serif" font-size="16" fill="#111">First Label Text</text><text x="90" y="62" font-family="Helvetica, Arial, sans-serif" font-size="16" fill="#c00">Colliding Label</text></svg>',
  },
  // 20: Sibling Mermaid cluster label collision (reproduces real Wave 2 vs Wave 0 defect)
  {
    name: 'mermaid-cluster-label-collision',
    expectedCodes: ['cluster-label-collision'],
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 500 200" width="500" height="200"><g class="cluster" id="W0"><rect x="20" y="20" width="220" height="150" fill="#ffffde" stroke="#aa3"/><g class="cluster-label"><text x="130" y="38" text-anchor="middle" font-size="14">Wave 0: In-Flight</text></g></g><g class="cluster" id="W2"><rect x="245" y="40" width="210" height="130" fill="#ffffde" stroke="#aa3"/><g class="cluster-label"><text x="290" y="58" text-anchor="middle" font-size="14">Wave 2: Unapproved Pre-Build Gates</text></g></g></svg>',
  },
  // 21-22: Zero-area nodes
  {
    name: 'zero-area-rect-node',
    expectedCodes: ['zero-area-node'],
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 120" width="300" height="120"><rect id="collapsed-box" x="100" y="40" width="0" height="40" fill="#eef" stroke="#333"/><rect x="180" y="40" width="90" height="40" fill="#eef" stroke="#333"/><text x="225" y="65" text-anchor="middle" font-size="14">Valid</text></svg>',
  },
  {
    name: 'zero-area-mermaid-node-group',
    expectedCodes: ['zero-area-node'],
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 120" width="300" height="120"><g class="node" id="dead-node" transform="translate(80, 50) scale(0)"><rect x="-40" y="-20" width="80" height="40" fill="#ececff" stroke="#9370db"/><text x="0" y="5" text-anchor="middle" font-size="14">Ghost</text></g><g class="node" id="live-node"><rect x="170" y="35" width="90" height="40" fill="#ececff" stroke="#9370db"/><text x="215" y="60" text-anchor="middle" font-size="14">Alive</text></g></svg>',
  },
];

export const CLEAN_FP_TRAP_FIXTURES: CleanTrapFixture[] = [
  // 1-8: Clean Mermaid diagrams including nested subgraphs, composite states, sequence, class, ER, gantt, CJK
  {
    name: 'mermaid-nested-subgraphs-lr',
    kind: 'mermaid',
    source: [
      'flowchart LR',
      '  subgraph Client["Client Layer"]',
      '    UI["Web App"]',
      '    CLI["CLI"]',
      '  end',
      '  subgraph Core["Core Cluster"]',
      '    subgraph Workers["Worker Pool"]',
      '      W1["Ingest"]',
      '      W2["Render"]',
      '    end',
      '    DB[("Postgres")]',
      '  end',
      '  UI --> W1',
      '  CLI --> W2',
      '  W1 --> DB',
      '  W2 --> DB',
    ].join('\n'),
  },
  {
    name: 'mermaid-nested-subgraphs-td',
    kind: 'mermaid',
    source: [
      'flowchart TD',
      '  subgraph L1["Ingestion"]',
      '    A["Webhook"] --> B["Verify"]',
      '  end',
      '  subgraph L2["Review Gate"]',
      '    C["Typecheck"]',
      '    D["Tests"]',
      '  end',
      '  B --> C',
      '  B --> D',
    ].join('\n'),
  },
  {
    name: 'mermaid-composite-state',
    kind: 'mermaid',
    source: [
      'stateDiagram-v2',
      '  [*] --> Ready',
      '  state Active {',
      '    [*] --> Parse',
      '    Parse --> Measure',
      '    Measure --> [*]',
      '  }',
      '  Ready --> Active',
      '  Active --> Done',
    ].join('\n'),
  },
  {
    name: 'mermaid-sequence-notes',
    kind: 'mermaid',
    source: [
      'sequenceDiagram',
      '  participant CLI as CLI',
      '  participant Page as Bundle',
      '  CLI->>Page: render(mmd)',
      '  Note over Page: Wait for fonts',
      '  Page-->>CLI: SVG string',
    ].join('\n'),
  },
  {
    name: 'mermaid-class-diagram',
    kind: 'mermaid',
    source: [
      'classDiagram',
      '  class Verifier {',
      '    +verify(svg)',
      '  }',
      '  class Report {',
      '    +string status',
      '    +Defect[] defects',
      '  }',
      '  Verifier --> Report',
    ].join('\n'),
  },
  {
    name: 'mermaid-er-diagram',
    kind: 'mermaid',
    source: [
      'erDiagram',
      '  PROJECT ||--o{ RUN : has',
      '  RUN ||--o{ ARTIFACT : emits',
    ].join('\n'),
  },
  {
    name: 'mermaid-gantt',
    kind: 'mermaid',
    source: [
      'gantt',
      '  title Soak Schedule',
      '  dateFormat YYYY-MM-DD',
      '  todayMarker off',
      '  section Rollout',
      '    Opt-in soak :a1, 2026-12-07, 7d',
      '    Review FP   :a2, after a1, 2d',
    ].join('\n'),
  },
  {
    name: 'mermaid-cjk-subgraphs',
    kind: 'mermaid',
    source: [
      'flowchart LR',
      '  subgraph S1["認証層"]',
      '    A["ログイン"] --> B["発行"]',
      '  end',
      '  subgraph S2["描画層"]',
      '    C["検証"]',
      '  end',
      '  B --> C',
    ].join('\n'),
  },
  // 9-11: Hand-authored nested architecture diagrams (container rects holding child service boxes & headers)
  {
    name: 'nested-arch-containers',
    kind: 'svg',
    source: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 520 260" width="520" height="260"><rect x="16" y="16" width="488" height="228" rx="12" fill="#f8fafc" stroke="#94a3b8" stroke-width="1.5"/><text x="32" y="42" font-family="Helvetica, Arial, sans-serif" font-size="16" font-weight="700" fill="#0f172a">Production VPC</text><rect x="36" y="60" width="210" height="164" rx="8" fill="#eff6ff" stroke="#60a5fa"/><text x="50" y="84" font-family="Helvetica, Arial, sans-serif" font-size="14" fill="#1e3a8a">Compute Tier</text><rect x="56" y="102" width="170" height="44" rx="6" fill="#ffffff" stroke="#3b82f6"/><text x="141" y="129" text-anchor="middle" font-family="Helvetica, Arial, sans-serif" font-size="14" fill="#1e293b">API Server</text><rect x="56" y="162" width="170" height="44" rx="6" fill="#ffffff" stroke="#3b82f6"/><text x="141" y="189" text-anchor="middle" font-family="Helvetica, Arial, sans-serif" font-size="14" fill="#1e293b">Worker</text><rect x="274" y="60" width="210" height="164" rx="8" fill="#f0fdf4" stroke="#4ade80"/><text x="288" y="84" font-family="Helvetica, Arial, sans-serif" font-size="14" fill="#14532d">Data Tier</text><rect x="294" y="118" width="170" height="52" rx="6" fill="#ffffff" stroke="#22c55e"/><text x="379" y="149" text-anchor="middle" font-family="Helvetica, Arial, sans-serif" font-size="14" fill="#1e293b">Postgres</text></svg>',
  },
  {
    name: 'nested-card-with-header-strip',
    kind: 'svg',
    source: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 180" width="360" height="180"><rect x="20" y="20" width="320" height="140" rx="10" fill="#ffffff" stroke="#cbd5e1"/><rect x="20" y="20" width="320" height="36" rx="10" fill="#e2e8f0"/><text x="36" y="43" font-family="Helvetica, Arial, sans-serif" font-size="14" font-weight="700" fill="#0f172a">Service Header</text><text x="36" y="88" font-family="Helvetica, Arial, sans-serif" font-size="13" fill="#334155">Handles webhook intake</text><text x="36" y="114" font-family="Helvetica, Arial, sans-serif" font-size="13" fill="#334155">Emits structured events</text></svg>',
  },
  {
    name: 'nested-three-level-zones',
    kind: 'svg',
    source: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 460 280" width="460" height="280"><rect x="10" y="10" width="440" height="260" fill="#f8fafc" stroke="#cbd5e1"/><rect x="30" y="40" width="400" height="210" fill="#f1f5f9" stroke="#94a3b8"/><rect x="55" y="75" width="350" height="150" fill="#e2e8f0" stroke="#64748b"/><rect x="90" y="120" width="120" height="50" fill="#fff" stroke="#334155"/><text x="150" y="150" text-anchor="middle" font-size="14">Node A</text><rect x="250" y="120" width="120" height="50" fill="#fff" stroke="#334155"/><text x="310" y="150" text-anchor="middle" font-size="14">Node B</text></svg>',
  },
  // 12-15: Intentional decorative clip-path & mask gradients (CRITICAL FP TRAPS!)
  {
    name: 'decorative-clippath-oversized-gradient',
    kind: 'svg',
    source: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 180" width="360" height="180"><defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#6366f1"/><stop offset="100%" stop-color="#ec4899"/></linearGradient><clipPath id="rounded"><rect x="24" y="24" width="312" height="132" rx="16"/></clipPath></defs><g clip-path="url(#rounded)"><rect x="-40" y="-40" width="460" height="260" fill="url(#bg)"/></g><text x="180" y="96" text-anchor="middle" font-family="Helvetica, Arial, sans-serif" font-size="18" fill="#ffffff">Gradient Hero</text></svg>',
  },
  {
    name: 'decorative-mask-radial-gradient',
    kind: 'svg',
    source: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 160" width="320" height="160"><defs><radialGradient id="rg"><stop offset="0%" stop-color="#38bdf8"/><stop offset="100%" stop-color="#0284c7"/></radialGradient><mask id="fadeMask"><rect x="20" y="20" width="280" height="120" rx="14" fill="#ffffff"/></mask></defs><rect x="-30" y="-30" width="380" height="220" fill="url(#rg)" mask="url(#fadeMask)"/><text x="160" y="86" text-anchor="middle" font-family="Helvetica, Arial, sans-serif" font-size="16" fill="#ffffff">Masked Badge</text></svg>',
  },
  {
    name: 'decorative-clippath-with-clean-text-inside',
    kind: 'svg',
    source: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 360 160" width="360" height="160"><defs><linearGradient id="cg" x1="0" y1="0" x2="1" y2="0"><stop offset="0%" stop-color="#dbeafe"/><stop offset="100%" stop-color="#ede9fe"/></linearGradient><clipPath id="panel"><rect x="30" y="20" width="300" height="120" rx="12"/></clipPath></defs><g clip-path="url(#panel)"><rect x="-20" y="-20" width="400" height="200" fill="url(#cg)"/><text x="180" y="86" text-anchor="middle" font-family="Helvetica, Arial, sans-serif" font-size="16" fill="#1e293b">Clean Inside Clipped Card</text></g></svg>',
  },
  {
    name: 'decorative-circular-avatar-clip',
    kind: 'svg',
    source: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 280 140" width="280" height="140"><defs><clipPath id="circ"><circle cx="70" cy="70" r="36"/></clipPath></defs><g clip-path="url(#circ)"><rect x="-10" y="-10" width="160" height="160" fill="#0ea5e9"/><circle cx="70" cy="56" r="14" fill="#f8fafc"/><circle cx="70" cy="100" r="24" fill="#f8fafc"/></g><text x="130" y="76" font-family="Helvetica, Arial, sans-serif" font-size="16" fill="#0f172a">System Actor</text></svg>',
  },
  // 16: Drop-shadow layered card
  {
    name: 'drop-shadow-layered-cards',
    kind: 'svg',
    source: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 420 140" width="420" height="140"><rect x="34" y="34" width="150" height="72" rx="8" fill="#000" opacity="0.12"/><rect x="30" y="30" width="150" height="72" rx="8" fill="#fff" stroke="#cbd5e1"/><text x="105" y="72" text-anchor="middle" font-family="Helvetica, Arial, sans-serif" font-size="15" fill="#1e293b">Frontend</text><rect x="234" y="34" width="150" height="72" rx="8" fill="#000" opacity="0.12"/><rect x="230" y="30" width="150" height="72" rx="8" fill="#fff" stroke="#cbd5e1"/><text x="305" y="72" text-anchor="middle" font-family="Helvetica, Arial, sans-serif" font-size="15" fill="#1e293b">Backend</text></svg>',
  },
  // 17-18: Clean bar chart and line chart (labels beside bars/lines)
  {
    name: 'clean-bar-chart',
    kind: 'svg',
    source: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 140" width="320" height="140"><line x1="90" y1="15" x2="90" y2="125" stroke="#64748b"/><text x="80" y="40" text-anchor="end" font-family="Helvetica, Arial, sans-serif" font-size="12" fill="#334155">Alpha</text><rect x="90" y="26" width="140" height="20" fill="#1e293b"/><text x="238" y="40" font-family="Helvetica, Arial, sans-serif" font-size="12" fill="#334155">70 ms</text><text x="80" y="78" text-anchor="end" font-family="Helvetica, Arial, sans-serif" font-size="12" fill="#334155">Beta</text><rect x="90" y="64" width="95" height="20" fill="#1e293b"/><text x="193" y="78" font-family="Helvetica, Arial, sans-serif" font-size="12" fill="#334155">48 ms</text><text x="80" y="114" text-anchor="end" font-family="Helvetica, Arial, sans-serif" font-size="12" fill="#334155">Gamma</text><rect x="90" y="100" width="55" height="20" fill="#1e293b"/><text x="153" y="114" font-family="Helvetica, Arial, sans-serif" font-size="12" fill="#334155">28 ms</text></svg>',
  },
  {
    name: 'clean-line-chart-with-arrows',
    kind: 'svg',
    source: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 340 160" width="340" height="160"><defs><marker id="okArr" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="#475569"/></marker></defs><rect x="24" y="55" width="90" height="44" rx="6" fill="#f1f5f9" stroke="#64748b"/><text x="69" y="82" text-anchor="middle" font-size="13">Input</text><path d="M114 77 L214 77" stroke="#475569" stroke-width="2" marker-end="url(#okArr)" fill="none"/><rect x="220" y="55" width="90" height="44" rx="6" fill="#f1f5f9" stroke="#64748b"/><text x="265" y="82" text-anchor="middle" font-size="13">Output</text></svg>',
  },
  // 19-20: Clean negative-origin viewBox & clean Excalidraw-shaped diagram
  {
    name: 'clean-negative-origin-viewbox',
    kind: 'svg',
    source: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="-50 -50 260 160" width="260" height="160"><rect x="-30" y="-30" width="220" height="120" rx="8" fill="#f8fafc" stroke="#475569"/><text x="80" y="36" text-anchor="middle" font-family="Helvetica, Arial, sans-serif" font-size="15" fill="#0f172a">Centered Origin</text></svg>',
  },
  {
    name: 'clean-excalidraw-boxes-and-arrow',
    kind: 'svg',
    source: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 420 120" width="420" height="120"><!-- svg-source:excalidraw --><rect x="0" y="0" width="420" height="120" fill="#ffffff"/><g stroke-linecap="round" transform="translate(20 30) rotate(0 65 30)"><path d="M0 0 L130 0 L130 60 L0 60 Z" stroke="#1e1e1e" stroke-width="2" fill="none"/></g><g transform="translate(20 48)"><text x="65" y="18" text-anchor="middle" font-family="Helvetica, Arial, sans-serif" font-size="16" fill="#1e1e1e">Start</text></g><g stroke-linecap="round"><g transform="translate(150 60)"><path d="M0 0 L115 0" stroke="#1e1e1e" stroke-width="2" fill="none"/></g><g transform="translate(255 54)"><path d="M0 0 L10 6 L0 12" stroke="#1e1e1e" stroke-width="2" fill="none"/></g></g><g transform="translate(175 34)"><text x="32" y="16" text-anchor="middle" font-family="Helvetica, Arial, sans-serif" font-size="13" fill="#1e1e1e">next</text></g><g stroke-linecap="round" transform="translate(270 30) rotate(0 65 30)"><path d="M0 0 L130 0 L130 60 L0 60 Z" stroke="#1e1e1e" stroke-width="2" fill="none"/></g><g transform="translate(270 48)"><text x="65" y="18" text-anchor="middle" font-family="Helvetica, Arial, sans-serif" font-size="16" fill="#1e1e1e">Finish</text></g></svg>',
  },
];

export const OVERSIZED_CAP_FIXTURES: Array<{ name: string; svg: string; targetWidthPx?: number }> = [
  {
    name: 'viewbox-20mp',
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 5000 4000"><rect x="100" y="100" width="400" height="200" fill="#eef" stroke="#333"/></svg>',
  },
  {
    name: 'explicit-dims-18mp',
    svg: '<svg xmlns="http://www.w3.org/2000/svg" width="6000" height="3000"><rect x="100" y="100" width="400" height="200" fill="#eef" stroke="#333"/></svg>',
  },
  {
    name: 'scaled-target-width-18.75mp',
    svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 600"><rect x="40" y="40" width="200" height="100" fill="#eef" stroke="#333"/></svg>',
    targetWidthPx: 5000,
  },
];
