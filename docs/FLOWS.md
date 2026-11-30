# Flows

Each session is a **flow**: a graph that decides how the conversation with the model is built and in what order things happen. A run starts at **Start** and moves one node at a time, like a state machine. Each node does its work, then leaves by one of its outputs, and the edge on that output decides what runs next. The run ends at an **End** node, when every path has reached an output with nothing connected, or when you stop it. An output with several connections runs all of them at the same time, and a step several connections lead into waits for every path that can still get there, then carries on with all of them (see [Paths at the same time](#paths-at-the-same-time)).

Click a node on the canvas to zoom into it and edit it at full size. A segment opens as the classic editor: system, user and assistant blocks, snippet trays, and Send. Its settings (and a knowledge node's) sit in a column on the right that can be resized, pinned open or folded to the edge like the other side panels, closed with its ×, and opened again with the settings button in the header. Press Escape or **← Flow** to zoom back out. Clicking a group zooms the canvas to fit that group; its ⚙ button opens the group's settings.

## Nodes

| Node | What it does | Outputs |
| --- | --- | --- |
| **Start** | Where a run begins. Holds the run's input (`{{input}}`) and the flow-wide settings. | next |
| **Segment** | Sends messages to the model and records its reply. | next, *On error* |
| **Condition** | Takes the first case whose expression is true. | one per case, *Else* |
| **Loop** | Repeats a path a number of times, once per item in a list, or while an expression is true (with a safety limit). Connect the end of the path back to the loop. Count and for-each loops can run every iteration at the same time. | *Each time* (*Each, at once*), *Done* |
| **Set variables** | Sets `vars.<name>` from expressions, e.g. a state machine's state, counters, or lists you build up. Switched to **Constants**, it isn't a step: see [Constants](#constants). | next (none as constants) |
| **Ask user** | Pauses and asks whoever is running the flow (human in the loop). The question can use Markdown and scrolls when it is long. Declining stops the run. | next |
| **Recall** | Reads a store memory: the latest entries, or the most relevant to a query (keyword or by meaning). Its output is the list of entries. | next |
| **Remember** | Writes to a store memory: adds an entry, replaces every entry, or forgets entries that mention something. | next |
| **End** | Finishes the run with a result (`{{last}}` by default). | none |
| **Memory** | Not a step. Injected into the segments it is connected to, or into every segment of the group it sits in. | context |
| **Knowledge** | Not a step. Documents to retrieve passages from (RAG), injected like memory. | context |
| **Group** | A container. Its settings apply to every segment inside it, including nested groups. | none |
| **Note** | A comment on the canvas. Never run. | none |

An output can lead to several places: connect it again to add another path. Remove a connection by selecting it and clicking its ✕. Memory and knowledge use the diamond handles: drag from a context node's top handle to a segment's or group's bottom handle.

### Segments

- **Messages** are templates, filled in when the run reaches the segment. Empty messages and snippet trays are never sent.
- **Ask the model for a reply**: switch this off to only add the messages to the conversation, for example few-shot examples or instructions for later segments.
- **Model, temperature, max tokens**: each segment can pick its own model, or inherit one from its group or the flow. A small, fast model can classify while a larger one writes the answer.
- **Sees**: the whole conversation, the last *n* messages, or nothing (isolated: only its own messages).
- **Setup only**: the segment runs, but neither its messages nor its reply stay in the conversation. Its output is still available to later steps as `{{nodes.<key>.output}}`. Use it for planning, query rewriting, classification and critique steps.
- **Structured output**: a JSON Schema the reply must match. The server constrains generation to it where it supports that (LM Studio does; an OpenAI-compatible server gets it as `response_format`), and the schema is also described in the system prompt. Replies are parsed (a ```` ```json ```` fence or surrounding prose is fine) and validated. If a reply doesn't match, the model is shown the problems and asked again, up to *Retries* times. The parsed value is the output, so conditions can read fields, e.g. `nodes.classify.output.category`.
- **Save as variable** also stores the output in `vars.<name>`.
- **Store memories**: for each store, *Reads* (its entries go into this segment's prompt, the same as connecting it to the segment) and *Writes* (the segment's output is added as an entry).
- **Several connections into it**: it waits for the paths and, by default, gets a message listing what each produced, so it can compare, rank, pick or classify them, or score each one for a condition to branch on (see below).
- **On error**: if something is connected to it, a failure (for example retries exhausted) goes down that path with `{{error}}` set, instead of stopping the run.

### Constants

Switch a **Set variables** node to **Constants** to define values every node can use, all run long, as `const.<name>`: a tone of voice for every segment, a word limit a condition checks, a list a loop goes through.

- **Not connected**: a constants node has no inputs or outputs (switching to constants removes its connections) and can sit anywhere on the canvas. Its values are worked out before the run starts, so they are there from Start on, on every path.
- **Values are text**, so a sentence needs no quotes. A value that is just a number is a number (`120`). `{{ }}` gives any other value (`{{["red", "green"]}}`) or one worked out from `{{input}}` or the constants before it (`{{upper(const.tone)}}`); with several constants nodes, the ones added first come first.
- **Read them** in any template (`{{const.tone}}`) or expression (`len(last) > const.limit`). The Variables button lists them.
- A constant that can't be worked out stops the run before it starts. Two constants with the same name are an error, and a reference to one that doesn't exist is a warning.
- Editing a constant during a run applies to the steps not yet run, like any edit; while an edit doesn't work out yet, the run keeps the values it had.
- Switching back to variables turns each value into an expression again (`Be brief.` becomes `"Be brief."`).

### Paths at the same time

There is no special node for running things at once. **Connect an output to several steps and they all run at the same time**, as many as you like. **Connect several paths into one step and it waits for them.**

- **Each path works on its own copy** of the conversation, variables, node outputs and memory, so paths never see each other's work while they run.
- **Where paths meet, the step waits for every path that can still get there.** A path that went another way (another case of a condition, a path that ended) isn't waited for, so connecting both cases of a condition into one step just works. The step then runs once.
- **Paths merge in a fixed order**: the order of their first steps on the canvas, top to bottom (then left to right), never the order they finished, so a run comes out the same however long each path takes. Where two paths set the same variable, the later one wins; a variable only one path changed keeps that change. Node outputs from every path stay readable (`{{nodes.<key>.output}}`), visits add up, and memory entries are kept from every path.
- **What arrived** is `{{inputs}}`: a list with one item per path (one item where only one path arrived), also kept as `{{nodes.<key>.inputs}}`. `{{last}}` is that list too where several paths met. `{{join(inputs, "\n\n")}}` gives them as text.
- **By name**, what arrived is `{{paths.<name>}}`, named after the step each path came from (`paths.critic`; a repeated key gets `_2`). `paths` belongs to the step the paths meet at; steps further on read the same outputs as `nodes.<key>.output`.
- **Where paths meet** (in the step's editor, shown when several connections lead into it):
  - **Wait for all** (default), or **Take the first**: go on with the first path to arrive and stop the others on their way.
  - **Keep each path's messages**: off by default, so the conversation carries on from before the paths split. On: each path's messages follow, one path after another.
  - Segments: **Show the paths' outputs to the model** (on by default) adds a message just before the segment's own listing what each path produced, under the title of the step it came from. A segment can then rank, compare, pick from or classify several candidates without any placeholders.
  - Segments: **Score each path** has the model score every path's output instead of replying freely. These settings sit at the top of a zoomed-in segment's settings column.

#### Comparing paths in a condition

A **Condition** that several paths lead into waits for them like any step, then its cases can compare them:

- `paths.critic.score > paths.fan.score`, for outputs with a number (a Structured output schema, say).
- `best(paths, "score") == "critic"`: `best` and `worst` give the name of the path with the highest or lowest value of a field (a dotted path such as `"review.score"`, or left out to compare the outputs themselves as numbers). Paths without a number there are skipped, and a tie goes to the first path.
- `len(paths.draft) > 200`, for text.

Its editor lists the paths arriving, with the number fields each produces, and **Add a case per path** adds one case for each, true for the path that wins (highest or lowest, by the field chosen), so each can be connected onwards. Text can't be compared on quality by an expression: put a segment with **Score each path** (below) just before the condition and compare its `bestScore`, or branch on its `best`.

#### Scoring paths

Switch on **Score each path** in a segment several paths lead into, choose the range (1 to 10 by default, worst to best), and say in the segment's messages what to score on. The segment is shown each path's output under the key of the step it came from (`plain`, `bold`; a repeated key gets `_2`), and replies with a reason and a whole-number score for each, as JSON constrained by a schema built for those paths. Replies out of range or missing a path are sent back with the problems, up to *Retries* times. Its own Structured output schema isn't used meanwhile.

Its output is ready for a **Condition** right after it:

| Field | Holds |
| --- | --- |
| `nodes.<key>.output.bestScore` | The top score, e.g. `nodes.judge.output.bestScore >= 7` |
| `nodes.<key>.output.best` | Which path scored best, e.g. `nodes.judge.output.best == "bold"` |
| `nodes.<key>.output.bestOutput` | What that path produced, to carry on with |
| `nodes.<key>.output.scores.<path>` | One path's score |
| `nodes.<key>.output.reasons.<path>` | Why it got that score |
| `nodes.<key>.output.ranking` | The path names, best first (a tie keeps the paths' order) |

- **Loops at the same time**: switch on *Run every iteration at the same time* on a count or for-each loop. Each iteration gets its own copy of the run (`{{loop.item}}`, `{{loop.index}}`, `{{loop.total}}` as usual); connect the end of *Each, at once* back to the loop. It waits for every iteration, then goes down *Done* with their results as its output, a list in iteration order.
- **Model calls at once** (flow settings, default 4) limits how many replies are generated at the same time across all paths. The server queues requests it can't take yet; in LM Studio, loading a model with more parallel predictions lets it answer several at once.
- **If a path fails**, the others are stopped and the run fails, unless the failing segment has an *On error* path. **End** finishes the whole run, stopping any other paths.
- Questions from Ask nodes on different paths are asked one at a time.
- Inside a path, `{{branch.name}}` (the key of its first step), `{{branch.index}}` and `{{branch.total}}` say which one it is.

### Groups

A group's settings apply to everything inside it. Nested groups override their outer groups, and a segment's own settings override them all.

- **System prompt**: added after the flow's and outer groups' system prompts, before the segment's own.
- **Model, temperature, max tokens, Sees, Setup only**: defaults for the segments inside.
- **Memory and knowledge**: any memory or knowledge node placed inside the group, or connected to it, is injected into every segment inside.

Drag a node onto a group to put it inside, and drag it out to take it out. Select several nodes and press Ctrl/⌘ + G to wrap them in a new group.

### Memory

| Kind | Injects |
| --- | --- |
| **Notes** | Fixed text (templated), such as facts about the user, a persona, or a style guide. |
| **Recent messages** | The last *n* messages of the conversation. Useful for isolated segments, such as a summariser. |
| **Store** | Entries written during runs. Injects the most recent entries or the most relevant ones (BM25 against a query, or the segment's question when the query comes out empty). With *Keep entries between runs* on, entries are saved in the workspace file, so they're encrypted with it, and they're there next time: long-term memory. A segment with a schema writes its output as readable lines (`Mood: calm`, `Topics: tea, rain`, nested fields indented) instead of JSON. A single field wrapping a list (`{"items": [...]}`) is dropped, and each item in the list becomes its own entry, so each can be recalled on its own. This saves tokens and reads better to the model; so does a placeholder for an object in a Remember step's text. Saved entries can be edited or removed in the memory's editor, even while a run is going: a run applies only the entries it added or forgot, so it doesn't undo edits made meanwhile. Entries saved as JSON before this can be rewritten as readable text with one click. A store keeps at most 1000 entries; past that the oldest are dropped, and the step that wrote the new one says so. |

A store is read and written in three ways:

- **In a segment's editor**, each store has *Reads* and *Writes* switches side by side. Reads puts its entries into the segment's prompt (it draws the connection on the canvas); Writes adds the segment's output as an entry.
- **Recall** steps read it on their own: the latest entries, or the most relevant to a query by keyword (BM25) or by meaning (an embedding model). The entries found are the step's output (a list) and can be saved as a variable, for conditions, placeholders or later segments.
- **Remember** steps write to it: add an entry (a placeholder such as `{{last}}` or `{{nodes.extract.output.fact}}`), replace every entry with one, or forget entries that mention something.

Undo and redo never change what runs wrote to a store.

Memory goes into the system prompt under a `## <title>` heading, or as a message just before the segment's own.

To see where memory and knowledge go, zoom into a segment: a marker sits at the top of its messages for what is added to the system prompt, and another just before its first user or assistant message for what is added as a message. Click a name in a marker to see what it holds, or, after a run, exactly what it recalled. In the run panel, recalled memory and knowledge are listed under each step and highlighted where they appear in what was sent. On the canvas, a memory or knowledge node shows how often the last run recalled it, and the connections it was recalled through are highlighted.

### Knowledge (RAG)

- **Documents**: paste text, or import text, Markdown, CSV, JSON or HTML files. Documents are stored in the workspace file.
- **Chunks**: documents are split at paragraphs, then lines, sentences and words, into chunks of about *Size* characters, with *Overlap* characters repeated between neighbours.
- **Search**:
  - *Keyword*: BM25. Works offline with no extra model.
  - *Semantic*: cosine similarity of embeddings from an embedding model on the model server (LM Studio or an OpenAI-compatible API). Vectors are cached, so unchanged documents aren't embedded again.
  - *Hybrid*: both rankings, combined with reciprocal rank fusion.
- **Passages**: the top *k* above *Min score*. *Prefer varied passages* uses maximal marginal relevance to skip near-duplicates.
- **Search for**: a template, `{{input}}` by default. If it comes out empty, for example with no run input, the segment's own question (its last user message) is searched for instead. Better retrieval usually comes from a setup segment that rewrites the question first: `{{nodes.rewrite.output.query}}`.
- The passages are numbered (`[1] Source (part 2)`) under the instructions, so the model can cite them.
- **Test search** in the editor shows what a query retrieves with the current settings.

## How a segment's prompt is built

1. **One system message**, in this order:
   - the flow's system prompt
   - the groups' system prompts, outermost first
   - memory and knowledge placed in the system prompt
   - the segment's own system blocks
   - the schema instructions
2. **The conversation so far**, as much as *Sees* allows.
3. **Memory and knowledge placed as a message.**
4. **The segment's own user and assistant messages.**

Consecutive messages from the same role are merged, since many chat templates require roles to alternate. Exactly what was sent is shown in the run panel under each step.

## Placeholders and expressions

Write `{{ … }}` in any message or template. Inside, use an **expression**:

| Name | Value |
| --- | --- |
| `input` | The run's input. |
| `last` | Output of the previous step (a list where paths met). |
| `inputs` | What arrived at this step: one item, or one per path where paths met. |
| `paths.<name>` | The same, by the key of the step each path came from. |
| `const.<name>` | Constants, the same all run long. |
| `vars.<name>` | Variables from Set, Ask and "Save as". |
| `nodes.<key>.output` / `.text` / `.visits` / `.error` / `.inputs` | Any node that has run. The key is shown on each card and can be renamed. |
| `loop.index` / `loop.iteration` / `loop.item` / `loop.total` | The loop being run. |
| `branch.name` / `branch.index` / `branch.total` | The path being run, where paths split. |
| `memory.<key>` | A memory's current text. |
| `error` | The latest error, on an *On error* path. |

Expressions support:

- paths: `a.b`, `a[0]`, `a["key"]`
- literals: numbers, strings, `true`, `false`, `null`, `[lists]`, `{ objects }`
- operators: `== != === !== < <= > >= && || ! and or not in ?? + - * / %` and `cond ? a : b`
- functions: `len lower upper trim contains startsWith endsWith matches replace split join number string bool json parse default exists type keys values first last slice append merge range round floor ceil abs min max best worst` (`best(paths, "score")` names the path with the highest score)

They are interpreted, not run as JavaScript (the CSP forbids `eval`, and flows can come from files). They can only read the values above and call the functions listed. Missing values read as `null` rather than failing. `==` compares numbers with numeric strings (`1 == "1"`), and empty strings, lists and objects count as false.

A template that is a single placeholder, such as `{{nodes.extract.output}}` in End's result, keeps its value's type (for example JSON).

In text, a placeholder for a list of texts (a Recall step's entries, say) reads as a bulleted list, one `- ` item per entry; other lists and objects read as JSON (use `join(...)` for another layout). Where paths meet, and when paths are scored, each path's output is shown to the model as readable `Field: value` lines rather than JSON.

The **Variables** button in a node's editor lists what's available. Drag an item into a message, or click it to copy.

## Running

- **Run** (Ctrl/⌘ + Enter on the canvas) runs from Start with the input in the toolbar.
- **Send** (Ctrl/⌘ + Enter inside a zoomed-in segment) **runs the flow up to that segment**, so it gets exactly what a run gives it: the conversation from the segments before it (as much as its *Sees* setting allows), what the paths that meet there produced, the variables, its memory and knowledge, and the settings it inherits. Paths that can't lead to it are skipped, and steps before it that are sent exactly what they were sent before reuse their earlier reply instead of asking the model again (marked *Reused* in the run panel), so only what you changed is generated. The steps show in the run panel like any run. If the run goes another way before reaching the segment (a condition, say), Send says so.
  - Send fills in an empty last assistant block, and carries on one that already has text, using the model's own prompt template so it continues the same message instead of starting a new one. Stopping and sending again continues the same reply; add an assistant block for a fresh one.
  - **Regenerate**, to the left of Send (which reads *Continue* while it would carry a reply on), writes the last reply again: the same as that block's own Regenerate. It shows once the last assistant block has text or thinking.
  - Each assistant block has **Regenerate** and **Continue from the caret** (Ctrl/⌘ + Shift + Enter). Continuing from the caret keeps the text before it, replaces the rest, and sends only the messages above that block. Models only see what comes before the caret, so they can't fill in a gap in the middle.
  - **Versions**: neither throws a reply away. The new reply goes into a new, last version of the block, and the text as it was stays as an earlier one; ‹ 2 / 3 › in the block's header switches between them. The version shown is the one the segment sends and Send carries on, so the conversation carries on from the one you pick. Switching works while a reply is being written too: it keeps going into its own version, which you can come back to (the header badge says which), and the others can be read and edited meanwhile. Editing changes only the version shown, and *Delete this version* (not while a reply is being written) removes it, showing the one before. Starting a version, switching (a quick run of switches counts once) and deleting are undo steps; the streamed text isn't, as with any reply. Stopped partway, the partial text stays as the new version; stopped or failing before any text, the new version goes away and, if it was shown, the one before shows again. Undoing back past a reply that is still being written stops it. Versions live in the block, so deleting saved runs, or older runs dropping off the limit, never removes one. A block keeps its last 50 versions.
  - **Thinking**: a reasoning model's thinking is saved with its reply (each version keeps its own) and can be edited in the block's *Thinking* section: delete what the model shouldn't follow, or write where it should go. *Continue thinking from the caret* (Ctrl/⌘ + Shift + Enter in the thinking) keeps the thinking before the caret, and the model thinks on from there and then writes the reply again, as a new version. *Add thinking* gives a reply with none a thinking to write, to start the model off. Send on a reply with thinking but no text yet (stopped while thinking, say) thinks on from the end of it. Carrying the reply on (Send, or Continue from the caret in the reply) sends all of its thinking first, so the reply follows it; *Regenerate* thinks afresh. Only the reply being written gets its thinking sent: earlier replies go into the conversation as their text alone, as models expect. The thinking is sent as `<think>…</think>` at the start of the reply so far, which suits models that think in those tags (Qwen3, DeepSeek R1, QwQ and others), not ones with another format (gpt-oss). With LM Studio the app formats the prompt with the model's template itself; with an OpenAI-compatible server the reply so far goes as the last, assistant message, so it depends on the server and the model's template (llama.cpp's server carries it on, hosted APIs such as OpenAI's don't take reasoning back).
- The flow is checked first. Errors (such as an invalid expression, a broken schema, no Start, or duplicate keys) stop the run. Warnings (such as an unreachable node, or a cycle with no condition, loop or question) don't. Problems show on the cards and in the toolbar.
- **Editing while it runs**: changes apply to every step the run hasn't started yet. Each step reads the flow as it is when the run gets to it, and where a step goes next follows the connections as they are when it finishes, so you can rewrite a later segment's messages, change a condition or rewire what comes next while an earlier segment is still replying. A segment waiting for its turn with the model (when more paths run at once than *Model calls at once* allows) is read again when its turn comes, just before its request goes out. A step already sent to the model, or already running, carries on as it was. A step deleted before the run gets to it ends that path. The run isn't checked again for problems, so a half-typed expression in a step it reaches fails the run as it would at the start.
- **Step limit** (flow settings, default 200): a run stops after this many steps, counted across all paths, so a loop that never ends can't run forever.
- **Every run is saved** in the workspace (encrypted with it), up to the last 100 per session. Opening a workspace shows each session's latest run again without running it: on the canvas, and in the run panel, which opens so earlier runs can be picked from its list. Pick an earlier one from the list at the top of the run panel to look at it again, steps and all; the canvas shows that run's path while you do. Runs can be deleted there too.
- The **run panel** sits beside the canvas: drag its edge to resize it, pin it open or unpin it to fold it to a rail at the window edge, or open it **full-size** (⤢, Escape to go back) to read long replies. Replies show as messages in the same colours as the segment editor's blocks. It shows:
  - every step: what was sent, the streamed reply, reasoning, retrieved passages and scores, attempts, timing and tokens. Steps on paths running at the same time are indented and labelled with their path.
  - the conversation as it built up
  - the variables
  - the output
- The canvas shows each node's status, how many times it ran, the live text of the running segment, and the path the run took.

## Editing the canvas

| Action | How |
| --- | --- |
| Add a node | Click it in the palette (left), or drag it onto the canvas or into a group |
| Open a node | Click it |
| Select | Shift-click, or Shift-drag a box |
| Move | Drag. Dropping onto a group puts the node inside it |
| Delete selection | Delete / Backspace |
| Duplicate / group selection | Ctrl/⌘ + D / Ctrl/⌘ + G |
| Undo / redo | Ctrl/⌘ + Z / Ctrl/⌘ + Shift + Z (text fields keep their own undo) |
| More actions | Right-click a node |
| Remove a connection | Select it and click its ✕ |

Cards show more detail as you zoom in: just the icon and title when zoomed out, a summary at normal zoom, and the full messages close up.

## Templates

Start a new session from a template (the ⌄ next to + in the tabs, or **Templates** on the canvas):

| Template | Pattern |
| --- | --- |
| **Conversation** | One segment that replies to `{{input}}`. |
| **Chatbot with memory** | A chat loop: Ask → condition (*bye* ends it) → reply → a setup-only segment that writes facts to a store memory, which the reply reads. |
| **Knowledge Q&A (RAG)** | Rewrite the question into a search query (setup only, schema) → answer from retrieved passages with citations. |
| **Router** | Classify with a schema-constrained enum → condition → specialised segments in a group with a shared system prompt. |
| **Draft, critique, revise** | Reflection: a loop where an editor (schema score and feedback) critiques against a style-guide memory, and a reviser rewrites until the score is good enough. |
| **Several perspectives** | Fan-out: Start connects to three isolated, setup-only segments in a group, which answer at the same time; a final segment they all connect to weighs up their views. |
| **Best of three** | Fan-out and score: three tries run at the same time, a segment with *Score each path* scores them, and a condition polishes the best if it scored 7 or more, or writes a better one using the reasons. |
| **Summarise in parts** | Map-reduce: split a text into parts, summarise every part at the same time in a parallel loop, then combine the summaries. |
| **Structured extraction** | Extract JSON matching a schema, compute a value from it, and return the merged result. |

## Under the hood

The engine is pure TypeScript with no Vue or I/O. The model server, embeddings and the Ask dialog are passed in, so it is fully unit-tested.

| File | What it holds |
| --- | --- |
| `app/lib/flow/types.ts` | The data model and node defaults |
| `app/lib/flow/graph.ts` | Connection rules, the order paths run in, what each node can reach, nesting, inherited settings, context sources, copying and repair |
| `app/lib/flow/engine.ts` | The interpreter: paths split where an output has several edges (each on a copy of the run's state) and merge where they meet; also runs up to a segment for its Send |
| `app/lib/flow/migrate.ts` | Turns v4 Parallel and Join nodes into plain wiring and parallel loops |
| `app/lib/flow/expression.ts`, `template.ts` | The expression language and placeholders |
| `app/lib/flow/score.ts` | Scoring the paths that meet at a segment: names, schema, message and output |
| `app/lib/flow/json-schema.ts` | Schema validation (interpreted, CSP-safe) and JSON extraction |
| `app/lib/flow/retrieval.ts` | Chunking, BM25, cosine similarity, rank fusion, MMR |
| `app/lib/flow/validate.ts` | The checks shown on the canvas |
| `app/lib/flow/templates.ts` | The starter flows |
| `app/stores/flowRun.ts` | Wires the engine to the services and the run panel |
| `app/stores/workspace.ts` | Flow editing and the undo history |
