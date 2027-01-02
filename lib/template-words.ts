/**
 * gstack#6046: words that are no part of a key when they stand in a template
 * (`user-profile-${id}`). They are the common words in the templates of 16
 * public TypeScript projects, without `password`, `secret` and the like. A
 * word that is missing here only means that its template still reports.
 */
export const TEMPLATE_WORDS: ReadonlySet<string> = new Set(`
accept accepted access account action active activity add address admin advanced after again age agent agents
alert alerts all already analyze and api apikey app are area assistant attribute auth author auto available
background badge bar base basic bearer because been before bench benchmark big billing block body border
branch bulk but button buttons cache call can cancel cannot card category cell change changed channel chat
check child claim cleanup clear client clock code col collection column columns com comment completed
component components config configured conflict conn consumed contains content context continue conversation
cost could count crashed create created current custom customer customers data decision default delete
deletion delivery demo dependency deployment description dev device discover discovery display doc docs
domain dot dropdown dup duplicate editing editor elements email empty enabled encrypted ended enter entry env
environment error event events evt exact example execute exists exit expected expired expires export external
extra failed fake fallback feature features fetch field fields file files filter find first flow folder for
foreground foreign format found frame from full function generation get ghost good got gradient grid group
has hashed have head header headers heading hidden hint history http https icon iframe image include index
info input instance instead interactive internal intro invalid item items its job json key label lag last
layer least left legacy library light limit line link lint list loader local locale localhost log logo major
manual many marker match max mcp medium member memory mention menu message metadata missing mobile mock mode
model month more move moved multiple must name new next node non none not note notification notify null
number oauth object oidc old one only open operator option optional options order org other out outbound over
overlay owned package padding page parallel parent passed path payload pending per permissions personal
placeholder please plugin png post preview previous primary priority probe process processing prod product
progress project prompts provider public pull query question radio random range rate read received recent
redirect ref refresh region reject reminder remove repeat replay reply reports request requested required
response retention return review right ring role room root rotated round route routes row run same schedule
schema scope script search secondary section secure segment select selector send server session set settings
setup shape shared should sibling signal signature signup site size skeleton skill slot slug small snippet
sort source src staging stale start started stat state status statuses step store string style sub submitted
subscriptions success summary support supported system tab table tabs target task telemetry template tenant
terminal test text that the theme this timed title toggle token tokens tool toolbar tools top topics
transcript transfer trigger true trust tsx turn txt type uid unexpected unknown unsupported update uploading
uri url urn usage use used user users valid validation value values variant verify version vertical video
view virtual visibility waiting warning webhook when which while whsec widget wire with workflow workflows
wrapper write wrong
`.trim().split(/\s+/));
