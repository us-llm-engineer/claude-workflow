-- Baseline schema: one migration that creates every table, index, view and trigger of this edition.

CREATE TABLE project (
  id INTEGER PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE CHECK (slug GLOB '[a-z0-9]*' AND slug NOT GLOB '*[^a-z0-9-]*' AND length(slug) BETWEEN 2 AND 60),
  title TEXT NOT NULL CHECK (length(trim(title)) > 0),
  open_decision_limit INTEGER NOT NULL DEFAULT 5 CHECK (open_decision_limit BETWEEN 1 AND 20),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
, uuid TEXT, strict_edges INTEGER NOT NULL DEFAULT 1 CHECK (strict_edges IN (0, 1)), loop_layer_cap INTEGER NOT NULL DEFAULT 4 CHECK (loop_layer_cap BETWEEN 2 AND 4));
CREATE TABLE repo (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64 AND name NOT GLOB '*[^A-Za-z0-9._-]*'),
  path TEXT NOT NULL CHECK (path GLOB '/*' AND length(path) > 1), head_ref TEXT,
  UNIQUE (project_id, name),
  UNIQUE (project_id, path),
  UNIQUE (id, project_id)
);
CREATE TABLE system_tag (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64 AND name NOT GLOB '*[^a-z0-9_-]*'),
  kind TEXT NOT NULL CHECK (kind IN ('client', 'subsystem', 'other')),
  UNIQUE (project_id, name),
  UNIQUE (id, project_id)
);
CREATE TABLE plan_item (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  key TEXT NOT NULL CHECK (length(key) BETWEEN 1 AND 64 AND key NOT GLOB '*[^a-z0-9_-]*'),
  title TEXT NOT NULL CHECK (length(trim(title)) > 0),
  weight INTEGER NOT NULL CHECK (weight BETWEEN 1 AND 100),
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0), uuid TEXT, sheet_id INTEGER REFERENCES sheet (id), is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
  UNIQUE (project_id, key),
  UNIQUE (id, project_id)
);
CREATE TABLE work_graph (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  key TEXT NOT NULL CHECK (length(key) BETWEEN 1 AND 64 AND key NOT GLOB '*[^a-z0-9_-]*'),
  title TEXT NOT NULL CHECK (length(trim(title)) > 0), description TEXT NOT NULL DEFAULT '', uuid TEXT, layered INTEGER NOT NULL DEFAULT 0 CHECK (layered IN (0, 1)),
  UNIQUE (project_id, key),
  UNIQUE (id, project_id)
);
CREATE TABLE plan_item_graph (
  plan_item_id INTEGER NOT NULL,
  work_graph_id INTEGER NOT NULL,
  project_id INTEGER NOT NULL REFERENCES project(id),
  PRIMARY KEY (plan_item_id, work_graph_id),
  FOREIGN KEY (plan_item_id, project_id) REFERENCES plan_item (id, project_id),
  FOREIGN KEY (work_graph_id, project_id) REFERENCES work_graph (id, project_id)
);
CREATE TABLE work_node (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  graph_id INTEGER NOT NULL,
  key TEXT NOT NULL CHECK (length(key) BETWEEN 1 AND 64 AND key NOT GLOB '*[^a-z0-9_-]*'),
  title TEXT NOT NULL CHECK (length(trim(title)) > 0),
  description TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'active', 'blocked', 'paused', 'done')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')), uuid TEXT, recovery INTEGER NOT NULL DEFAULT 0 CHECK (recovery IN (0, 1)), soon_reason TEXT CHECK (soon_reason IS NULL OR length(trim(soon_reason)) BETWEEN 3 AND 300),
  UNIQUE (project_id, key),
  UNIQUE (id, project_id),
  UNIQUE (graph_id, id),
  FOREIGN KEY (graph_id, project_id) REFERENCES work_graph (id, project_id)
);
CREATE TABLE work_edge (
  graph_id INTEGER NOT NULL,
  from_node_id INTEGER NOT NULL,
  to_node_id INTEGER NOT NULL,
  PRIMARY KEY (graph_id, from_node_id, to_node_id),
  CHECK (from_node_id <> to_node_id),
  FOREIGN KEY (graph_id, from_node_id) REFERENCES work_node (graph_id, id),
  FOREIGN KEY (graph_id, to_node_id) REFERENCES work_node (graph_id, id)
);
CREATE TABLE node_tag (
  node_id INTEGER NOT NULL,
  system_tag_id INTEGER NOT NULL,
  project_id INTEGER NOT NULL REFERENCES project(id),
  PRIMARY KEY (node_id, system_tag_id),
  FOREIGN KEY (node_id, project_id) REFERENCES work_node (id, project_id),
  FOREIGN KEY (system_tag_id, project_id) REFERENCES system_tag (id, project_id)
);
CREATE TABLE deadline (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  node_id INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('point', 'interval')),
  due_at TEXT NOT NULL,
  interval_minutes INTEGER CHECK (interval_minutes IS NULL OR interval_minutes BETWEEN 1 AND 525600),
  set_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  author TEXT NOT NULL CHECK (author IN ('agent', 'human')),
  reason TEXT NOT NULL DEFAULT '',
  improves_id INTEGER,
  improvement_kind TEXT CHECK (improvement_kind IN ('correction', 'refinement', 'supersession')),
  improvement_reason TEXT,
  CHECK ((kind = 'interval') = (interval_minutes IS NOT NULL)),
  CHECK (due_at >= set_at),
  CHECK (kind = 'point' OR abs((julianday(due_at) - julianday(set_at)) * 1440.0 - interval_minutes) < 0.01),
  CHECK ((improves_id IS NULL) = (improvement_kind IS NULL) AND (improvement_kind IS NULL) = (improvement_reason IS NULL)),
  UNIQUE (id, project_id),
  FOREIGN KEY (node_id, project_id) REFERENCES work_node (id, project_id),
  FOREIGN KEY (improves_id, project_id) REFERENCES deadline (id, project_id)
);
CREATE TABLE deadline_alert (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  deadline_id INTEGER NOT NULL,
  level TEXT NOT NULL CHECK (level IN ('near', 'passed')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (deadline_id, level),
  FOREIGN KEY (deadline_id, project_id) REFERENCES deadline (id, project_id)
);
CREATE TABLE checklist_item (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  node_id INTEGER NOT NULL,
  key TEXT NOT NULL CHECK (length(key) BETWEEN 1 AND 64 AND key NOT GLOB '*[^a-z0-9_-]*'),
  title TEXT NOT NULL CHECK (length(trim(title)) > 0), uuid TEXT,
  UNIQUE (node_id, key),
  UNIQUE (id, project_id),
  FOREIGN KEY (node_id, project_id) REFERENCES work_node (id, project_id)
);
CREATE TABLE evidence (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  checklist_item_id INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('ci_job', 'commit', 'test', 'document', 'other')),
  pointer TEXT NOT NULL CHECK (length(trim(pointer)) > 0),
  result TEXT NOT NULL CHECK (result IN ('pass', 'fail')),
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  improves_id INTEGER,
  improvement_kind TEXT CHECK (improvement_kind IN ('correction', 'refinement', 'supersession')),
  improvement_reason TEXT, ticked INTEGER NOT NULL DEFAULT 0 CHECK (ticked IN (0, 1)), takeover_reason TEXT CHECK (takeover_reason IS NULL OR length(takeover_reason) BETWEEN 15 AND 600),
  CHECK (kind <> 'commit' OR (pointer NOT GLOB '*[^0-9a-f]*' AND length(pointer) BETWEEN 7 AND 40)),
  CHECK ((improves_id IS NULL) = (improvement_kind IS NULL) AND (improvement_kind IS NULL) = (improvement_reason IS NULL)),
  UNIQUE (id, project_id),
  FOREIGN KEY (checklist_item_id, project_id) REFERENCES checklist_item (id, project_id),
  FOREIGN KEY (improves_id, project_id) REFERENCES evidence (id, project_id)
);
CREATE TABLE blocker (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  node_id INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('human', 'ci', 'node', 'external')),
  reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
  blocking_node_id INTEGER,
  opened_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  closed_at TEXT CHECK (closed_at IS NULL OR closed_at >= opened_at),
  CHECK ((kind = 'node') = (blocking_node_id IS NOT NULL)),
  CHECK (blocking_node_id IS NULL OR blocking_node_id <> node_id),
  UNIQUE (id, project_id),
  FOREIGN KEY (node_id, project_id) REFERENCES work_node (id, project_id),
  FOREIGN KEY (blocking_node_id, project_id) REFERENCES work_node (id, project_id)
);
CREATE TABLE decision (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  key TEXT NOT NULL CHECK (length(key) BETWEEN 1 AND 64 AND key NOT GLOB '*[^a-z0-9_-]*'),
  text TEXT NOT NULL CHECK (length(trim(text)) > 0),
  why TEXT NOT NULL CHECK (length(trim(why)) > 0),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  improves_id INTEGER,
  improvement_kind TEXT CHECK (improvement_kind IN ('correction', 'refinement', 'supersession')),
  improvement_reason TEXT, uuid TEXT,
  CHECK ((improves_id IS NULL) = (improvement_kind IS NULL) AND (improvement_kind IS NULL) = (improvement_reason IS NULL)),
  UNIQUE (id, project_id),
  FOREIGN KEY (improves_id, project_id) REFERENCES decision (id, project_id)
);
CREATE TABLE decision_scope (
  decision_id INTEGER NOT NULL,
  node_id INTEGER NOT NULL,
  project_id INTEGER NOT NULL REFERENCES project(id),
  PRIMARY KEY (decision_id, node_id),
  FOREIGN KEY (decision_id, project_id) REFERENCES decision (id, project_id),
  FOREIGN KEY (node_id, project_id) REFERENCES work_node (id, project_id)
);
CREATE TABLE decision_event (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  decision_id INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('made', 'changed', 'paused', 'resumed', 'rejected')),
  author TEXT NOT NULL CHECK (author IN ('agent', 'human')),
  comment TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK ((kind IN ('made', 'changed') AND author = 'agent') OR (kind IN ('paused', 'resumed', 'rejected') AND author = 'human')),
  UNIQUE (id, project_id),
  FOREIGN KEY (decision_id, project_id) REFERENCES decision (id, project_id)
);
CREATE TABLE comment (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  decision_id INTEGER,
  node_id INTEGER,
  author TEXT NOT NULL CHECK (author IN ('agent', 'human')),
  body TEXT NOT NULL CHECK (length(trim(body)) > 0),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK ((decision_id IS NULL) <> (node_id IS NULL)),
  FOREIGN KEY (decision_id, project_id) REFERENCES decision (id, project_id),
  FOREIGN KEY (node_id, project_id) REFERENCES work_node (id, project_id)
);
CREATE TABLE open_decision (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  key TEXT NOT NULL CHECK (length(key) BETWEEN 1 AND 64 AND key NOT GLOB '*[^a-z0-9_-]*'),
  question TEXT NOT NULL CHECK (length(trim(question)) > 0),
  multi_select INTEGER NOT NULL DEFAULT 0 CHECK (multi_select IN (0, 1)),
  allow_other INTEGER NOT NULL DEFAULT 1 CHECK (allow_other IN (0, 1)),
  recommended_option_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')), uuid TEXT, responder TEXT NOT NULL DEFAULT 'human' CHECK (responder IN ('human', 'creator')), asked_by TEXT NOT NULL DEFAULT 'creator' CHECK (asked_by IN ('creator', 'worker', 'peer')), gap_kind TEXT CHECK (gap_kind IN ('reading', 'test_report')), gap_node_id INTEGER REFERENCES work_node (id) ON DELETE SET NULL, gap_note TEXT NOT NULL DEFAULT '' CHECK (length(gap_note) <= 500), reopens_id INTEGER REFERENCES open_decision (id), research_at TEXT,
  UNIQUE (project_id, key),
  UNIQUE (id, project_id),
  FOREIGN KEY (recommended_option_id, id) REFERENCES open_decision_option (id, open_decision_id)
);
CREATE TABLE open_decision_option (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  open_decision_id INTEGER NOT NULL,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 1),
  label TEXT NOT NULL CHECK (length(trim(label)) > 0),
  description TEXT NOT NULL DEFAULT '',
  UNIQUE (open_decision_id, ordinal),
  UNIQUE (open_decision_id, label),
  UNIQUE (id, open_decision_id),
  FOREIGN KEY (open_decision_id, project_id) REFERENCES open_decision (id, project_id)
);
CREATE TABLE decision_reply (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  open_decision_id INTEGER NOT NULL,
  other_text TEXT CHECK (other_text IS NULL OR length(trim(other_text)) > 0),
  comment TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')), answered_by TEXT NOT NULL DEFAULT 'human' CHECK (answered_by IN ('human', 'creator')),
  UNIQUE (open_decision_id),
  UNIQUE (id, open_decision_id),
  FOREIGN KEY (open_decision_id, project_id) REFERENCES open_decision (id, project_id)
);
CREATE TABLE decision_reply_option (
  reply_id INTEGER NOT NULL,
  open_decision_id INTEGER NOT NULL,
  option_id INTEGER NOT NULL,
  PRIMARY KEY (reply_id, option_id),
  FOREIGN KEY (reply_id, open_decision_id) REFERENCES decision_reply (id, open_decision_id),
  FOREIGN KEY (option_id, open_decision_id) REFERENCES open_decision_option (id, open_decision_id)
);
CREATE TABLE visit (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  seen_through INTEGER NOT NULL DEFAULT 0 CHECK (seen_through >= 0),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE TABLE presence (
  project_id INTEGER NOT NULL REFERENCES project(id),
  role TEXT NOT NULL CHECK (role IN ('agent', 'monitor', 'ui')),
  label TEXT NOT NULL CHECK (length(trim(label)) BETWEEN 1 AND 64),
  last_seen_at TEXT NOT NULL,
  PRIMARY KEY (project_id, role, label)
);
CREATE VIEW v_node_progress AS
SELECT n.id AS node_id, n.project_id, n.graph_id, n.key, n.title, n.state,
  (SELECT COUNT(*) FROM checklist_item c WHERE c.node_id = n.id) AS items,
  (SELECT COUNT(*) FROM v_checklist_status s WHERE s.node_id = n.id AND s.done = 1) AS done_items
FROM work_node n;
CREATE VIEW v_node_percent AS
SELECT p.node_id, p.project_id, p.graph_id, p.key, p.title, p.state, p.items, p.done_items,
  CASE WHEN p.items = 0 THEN 0.0 ELSE ROUND(100.0 * p.done_items / p.items, 1) END AS percent
FROM v_node_progress p;
CREATE VIEW v_decision_state AS
SELECT d.id AS decision_id, d.project_id, d.key, d.text, d.why,
  (SELECT CASE e.kind WHEN 'made' THEN 'active' WHEN 'resumed' THEN 'active' WHEN 'paused' THEN 'paused'
     WHEN 'rejected' THEN 'rejected' WHEN 'changed' THEN 'superseded' END
   FROM decision_event e WHERE e.decision_id = d.id ORDER BY e.id DESC LIMIT 1) AS state,
  (SELECT e.comment FROM decision_event e WHERE e.decision_id = d.id ORDER BY e.id DESC LIMIT 1) AS last_comment,
  (SELECT e.author FROM decision_event e WHERE e.decision_id = d.id ORDER BY e.id DESC LIMIT 1) AS last_author
FROM decision d
WHERE NOT EXISTS (SELECT 1 FROM decision n WHERE n.improves_id = d.id);
CREATE VIEW v_node_decision_mark AS
SELECT ds.node_id, ds.project_id, s.decision_id, s.key, s.state
FROM decision_scope ds
JOIN v_decision_state s ON s.decision_id = ds.decision_id
WHERE s.state IN ('paused', 'rejected');
CREATE VIEW v_node_red AS
SELECT n.id AS node_id, n.project_id, 'state' AS kind, 'Marked blocked by the agent' AS reason
FROM work_node n WHERE n.state = 'blocked'
UNION ALL
SELECT b.node_id, b.project_id, b.kind, 'Open ' || b.kind || ' blocker: ' || b.reason
FROM blocker b WHERE b.closed_at IS NULL;
CREATE VIEW v_deadline_current AS
SELECT d.id AS deadline_id, d.project_id, d.node_id, d.kind, d.due_at, d.interval_minutes, d.set_at, d.author, d.reason
FROM deadline d
WHERE d.id = (SELECT MAX(d2.id) FROM deadline d2 WHERE d2.node_id = d.node_id);
CREATE TRIGGER evidence_append_only_update BEFORE UPDATE ON evidence
BEGIN SELECT RAISE(ABORT, 'evidence is append-only: insert a row that improves the old one'); END;
CREATE TRIGGER decision_reply_append_only_update BEFORE UPDATE ON decision_reply
BEGIN SELECT RAISE(ABORT, 'decision_reply is append-only'); END;
CREATE TRIGGER deadline_append_only_update BEFORE UPDATE ON deadline
BEGIN SELECT RAISE(ABORT, 'deadline is append-only: set a new deadline that improves the old one'); END;
CREATE TRIGGER deadline_alert_append_only_update BEFORE UPDATE ON deadline_alert
BEGIN SELECT RAISE(ABORT, 'deadline_alert is append-only'); END;
CREATE TRIGGER blocker_close_only_update BEFORE UPDATE ON blocker
WHEN OLD.closed_at IS NOT NULL
  OR NEW.closed_at IS NULL
  OR NEW.reason <> OLD.reason OR NEW.kind <> OLD.kind OR NEW.node_id <> OLD.node_id
  OR NEW.opened_at <> OLD.opened_at
BEGIN SELECT RAISE(ABORT, 'a blocker may only be closed once; its reason and opening stay fixed'); END;
CREATE TRIGGER work_node_done_needs_evidence BEFORE UPDATE OF state ON work_node
WHEN NEW.state = 'done' AND OLD.state <> 'done' AND (
  NOT EXISTS (SELECT 1 FROM checklist_item c JOIN evidence e ON e.checklist_item_id = c.id
              WHERE c.node_id = NEW.id AND e.result = 'pass')
  OR EXISTS (SELECT 1 FROM v_checklist_status s WHERE s.node_id = NEW.id AND s.done = 0)
)
BEGIN SELECT RAISE(ABORT, 'a node can be done only when it has passing evidence and every checklist item is evidenced'); END;
CREATE TRIGGER work_edge_no_cycle BEFORE INSERT ON work_edge
WHEN EXISTS (
  WITH RECURSIVE reach(node_id) AS (
    SELECT NEW.to_node_id
    UNION
    SELECT e.to_node_id FROM work_edge e JOIN reach r ON e.from_node_id = r.node_id WHERE e.graph_id = NEW.graph_id
  )
  SELECT 1 FROM reach WHERE node_id = NEW.from_node_id
)
BEGIN SELECT RAISE(ABORT, 'work_edge would create a cycle inside the graph'); END;
CREATE TRIGGER decision_reply_option_single_choice BEFORE INSERT ON decision_reply_option
WHEN (SELECT multi_select FROM open_decision od WHERE od.id = NEW.open_decision_id) = 0
  AND EXISTS (SELECT 1 FROM decision_reply_option x WHERE x.reply_id = NEW.reply_id)
BEGIN SELECT RAISE(ABORT, 'this question accepts one option only'); END;
CREATE UNIQUE INDEX decision_key_root ON decision (project_id, key) WHERE improves_id IS NULL;
CREATE VIRTUAL TABLE search_index USING fts5(kind UNINDEXED, ref_id UNINDEXED, body);
CREATE TABLE node_control_event (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  node_id INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('paused', 'resumed', 'blocked', 'unblocked')),
  author TEXT NOT NULL DEFAULT 'human' CHECK (author = 'human'),
  comment TEXT NOT NULL DEFAULT '',
  from_state TEXT NOT NULL CHECK (from_state IN ('pending', 'active', 'blocked', 'paused', 'done')),
  to_state TEXT NOT NULL CHECK (to_state IN ('pending', 'active', 'blocked', 'paused')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK (kind <> 'blocked' OR length(trim(comment)) > 0),
  CHECK (kind <> 'paused' OR to_state = 'paused'),
  CHECK (kind <> 'blocked' OR to_state = 'blocked'),
  CHECK (kind NOT IN ('resumed', 'unblocked') OR to_state NOT IN ('paused', 'blocked') OR from_state = to_state),
  UNIQUE (id, project_id),
  FOREIGN KEY (node_id, project_id) REFERENCES work_node (id, project_id)
);
CREATE INDEX node_control_event_node ON node_control_event (node_id, id);
CREATE TRIGGER node_control_event_no_update BEFORE UPDATE ON node_control_event
BEGIN SELECT RAISE(ABORT, 'node_control_event is append-only'); END;
CREATE TABLE nudge (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  work_graph_id INTEGER,
  node_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK ((work_graph_id IS NULL) <> (node_id IS NULL)),
  UNIQUE (id, project_id),
  FOREIGN KEY (work_graph_id, project_id) REFERENCES work_graph (id, project_id),
  FOREIGN KEY (node_id, project_id) REFERENCES work_node (id, project_id)
);
CREATE TRIGGER nudge_no_update BEFORE UPDATE ON nudge
BEGIN SELECT RAISE(ABORT, 'nudge is append-only'); END;
CREATE VIEW v_graph_progress AS
SELECT g.id AS work_graph_id, g.project_id, g.key,
  COUNT(np.node_id) AS node_count,
  CASE WHEN COUNT(np.node_id) = 0 THEN 0.0 ELSE ROUND(AVG(np.percent), 1) END AS percent
FROM work_graph g LEFT JOIN v_node_percent np ON np.graph_id = g.id
GROUP BY g.id;
CREATE TABLE decision_implies (
  project_id INTEGER NOT NULL REFERENCES project(id),
  from_decision_id INTEGER NOT NULL,
  to_decision_id INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (from_decision_id, to_decision_id),
  CHECK (from_decision_id <> to_decision_id),
  FOREIGN KEY (from_decision_id, project_id) REFERENCES decision (id, project_id),
  FOREIGN KEY (to_decision_id, project_id) REFERENCES decision (id, project_id)
);
CREATE VIEW v_decision_reach AS
WITH RECURSIVE r(from_id, to_id, vertices) AS (
  SELECT id, id, 1 FROM decision
  UNION ALL
  SELECT r.from_id, i.to_decision_id, r.vertices + 1 FROM r JOIN decision_implies i ON i.from_decision_id = r.to_id
  WHERE r.vertices < 64
)
SELECT from_id, to_id, MAX(vertices) AS vertices FROM r GROUP BY from_id, to_id;
CREATE TRIGGER decision_implies_rules BEFORE INSERT ON decision_implies
BEGIN
  SELECT RAISE(ABORT, 'that link would make decisions imply each other in a loop')
    WHERE EXISTS (SELECT 1 FROM v_decision_reach WHERE from_id = NEW.to_decision_id AND to_id = NEW.from_decision_id);
  SELECT RAISE(ABORT, 'a straight chain of decisions holds at most 4 decisions')
    WHERE (SELECT MAX(vertices) FROM v_decision_reach WHERE to_id = NEW.from_decision_id)
        + (SELECT MAX(vertices) FROM v_decision_reach WHERE from_id = NEW.to_decision_id) > 4;
END;
CREATE TRIGGER decision_implies_no_update BEFORE UPDATE ON decision_implies
BEGIN SELECT RAISE(ABORT, 'decision_implies is append-only'); END;
CREATE TABLE attempt (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  node_id INTEGER NOT NULL,
  number INTEGER NOT NULL CHECK (number >= 1),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (node_id, number),
  UNIQUE (id, project_id),
  FOREIGN KEY (node_id, project_id) REFERENCES work_node (id, project_id)
);
CREATE TABLE attempt_entry (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  attempt_id INTEGER NOT NULL,
  body TEXT NOT NULL CHECK (length(trim(body)) > 0 AND length(body) <= 1000),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (attempt_id, project_id) REFERENCES attempt (id, project_id)
);
CREATE INDEX attempt_entry_attempt ON attempt_entry (attempt_id, id);
CREATE TRIGGER attempt_no_update BEFORE UPDATE ON attempt
BEGIN SELECT RAISE(ABORT, 'attempt is append-only'); END;
CREATE TRIGGER attempt_entry_no_update BEFORE UPDATE ON attempt_entry
BEGIN SELECT RAISE(ABORT, 'attempt_entry is append-only'); END;
CREATE TABLE agent_session (
  project_id INTEGER PRIMARY KEY REFERENCES project(id),
  session_id TEXT NOT NULL CHECK (length(trim(session_id)) > 0),
  bound_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE TABLE channel_outbox (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  kind TEXT NOT NULL CHECK (length(kind) > 0),
  subject TEXT NOT NULL CHECK (length(subject) > 0),
  action_id INTEGER,
  content TEXT NOT NULL CHECK (length(trim(content)) > 0),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  delivered_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error TEXT
, target_session TEXT CHECK (target_session IS NULL OR length(target_session) BETWEEN 8 AND 80), failures INTEGER NOT NULL DEFAULT 0 CHECK (failures >= 0), dead_at TEXT);
CREATE INDEX channel_outbox_waiting ON channel_outbox (project_id, id) WHERE delivered_at IS NULL;
CREATE TRIGGER channel_outbox_delivery_only BEFORE UPDATE ON channel_outbox
WHEN OLD.delivered_at IS NOT NULL
  OR NEW.kind <> OLD.kind OR NEW.subject <> OLD.subject OR NEW.content <> OLD.content
  OR NEW.project_id <> OLD.project_id OR NEW.created_at <> OLD.created_at
  OR NEW.action_id IS NOT OLD.action_id
BEGIN SELECT RAISE(ABORT, 'a channel message changes only its delivery fields, and only until delivered'); END;
CREATE TABLE log_deletion (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  mode TEXT NOT NULL CHECK (mode IN ('selected', 'non_decision')),
  removed INTEGER NOT NULL CHECK (removed >= 0),
  decision_items TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (id, project_id)
);
CREATE TRIGGER log_deletion_append_only_update BEFORE UPDATE ON log_deletion
BEGIN SELECT RAISE(ABORT, 'log_deletion is append-only'); END;
CREATE TABLE prompt_template (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  key TEXT NOT NULL CHECK (length(key) BETWEEN 1 AND 64 AND key NOT GLOB '*[^a-z0-9_-]*'),
  title TEXT NOT NULL CHECK (length(trim(title)) > 0 AND length(title) <= 120),
  text TEXT NOT NULL CHECK (length(trim(text)) > 0 AND length(text) <= 4000),
  ordinal INTEGER NOT NULL DEFAULT 0,
  retired INTEGER NOT NULL DEFAULT 0 CHECK (retired IN (0, 1)),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (project_id, key),
  UNIQUE (id, project_id)
);
CREATE TABLE prompt_send (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  prompt_id INTEGER NOT NULL,
  text TEXT NOT NULL CHECK (length(trim(text)) > 0 AND length(text) <= 4000),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (prompt_id, project_id) REFERENCES prompt_template (id, project_id),
  UNIQUE (id, project_id)
);
CREATE TRIGGER prompt_send_append_only_update BEFORE UPDATE ON prompt_send
BEGIN SELECT RAISE(ABORT, 'prompt_send is append-only'); END;
CREATE TABLE optional_event (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  node_id INTEGER NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('queue', 'release')),
  reason TEXT NOT NULL CHECK (length(trim(reason)) > 0 AND length(reason) <= 1000),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (node_id, project_id) REFERENCES work_node (id, project_id)
);
CREATE TRIGGER optional_event_append_only_update BEFORE UPDATE ON optional_event
BEGIN SELECT RAISE(ABORT, 'optional_event is append-only'); END;
CREATE VIEW v_optional_queue AS
  SELECT e.project_id, e.node_id, e.reason, e.created_at FROM optional_event e
  WHERE e.action = 'queue' AND e.id = (SELECT MAX(x.id) FROM optional_event x WHERE x.node_id = e.node_id);
CREATE VIEW v_plan_progress AS
SELECT p.id AS plan_item_id, p.project_id, p.key, p.title, p.weight,
  (SELECT COUNT(*) FROM plan_item_graph pg JOIN work_node n ON n.graph_id = pg.work_graph_id
    WHERE pg.plan_item_id = p.id AND n.id NOT IN (SELECT node_id FROM v_optional_queue)) AS node_count,
  (SELECT COUNT(*) FROM plan_item_graph pg JOIN work_node n ON n.graph_id = pg.work_graph_id
    WHERE pg.plan_item_id = p.id AND n.id IN (SELECT node_id FROM v_optional_queue)) AS optional_count,
  (SELECT CASE WHEN COUNT(*) = 0 THEN 0.0 ELSE ROUND(AVG(np.percent), 1) END
    FROM plan_item_graph pg
    JOIN work_node n ON n.graph_id = pg.work_graph_id
    JOIN v_node_percent np ON np.node_id = n.id
    WHERE pg.plan_item_id = p.id AND n.id NOT IN (SELECT node_id FROM v_optional_queue)) AS percent
FROM plan_item p;
CREATE TABLE sheet (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  key TEXT NOT NULL CHECK (length(key) BETWEEN 1 AND 64 AND key NOT GLOB '*[^a-z0-9_-]*'),
  title TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 60),
  ordinal INTEGER NOT NULL DEFAULT 0 CHECK (ordinal BETWEEN 0 AND 10000),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')), uuid TEXT,
  UNIQUE (project_id, key),
  UNIQUE (id, project_id)
);
CREATE TABLE sheet_graph (
  sheet_id INTEGER NOT NULL,
  work_graph_id INTEGER NOT NULL,
  project_id INTEGER NOT NULL,
  PRIMARY KEY (sheet_id, work_graph_id),
  FOREIGN KEY (sheet_id, project_id) REFERENCES sheet(id, project_id) ON DELETE CASCADE,
  FOREIGN KEY (work_graph_id, project_id) REFERENCES work_graph(id, project_id) ON DELETE CASCADE
);
CREATE VIEW v_sheet_plan AS
SELECT s.id AS sheet_id, s.project_id, p.id AS plan_item_id, p.weight,
  (SELECT AVG(np.percent) FROM plan_item_graph pg
     JOIN work_node n ON n.graph_id = pg.work_graph_id
     JOIN v_node_percent np ON np.node_id = n.id
   WHERE pg.plan_item_id = p.id
     AND n.id NOT IN (SELECT node_id FROM v_optional_queue)
     AND (NOT EXISTS (SELECT 1 FROM sheet_graph x WHERE x.sheet_id = s.id)
          OR n.graph_id IN (SELECT work_graph_id FROM sheet_graph x WHERE x.sheet_id = s.id))) AS percent
FROM sheet s JOIN plan_item p ON p.project_id = s.project_id;
CREATE VIEW v_sheet_progress AS
SELECT s.id AS sheet_id, s.project_id,
  COALESCE((SELECT CASE WHEN SUM(sp.weight) = 0 THEN 0.0 ELSE ROUND(SUM(sp.weight * sp.percent) * 1.0 / SUM(sp.weight), 1) END
            FROM v_sheet_plan sp WHERE sp.sheet_id = s.id AND sp.percent IS NOT NULL), 0.0) AS percent
FROM sheet s;
CREATE TABLE obs_setting (
  project_id INTEGER NOT NULL REFERENCES project(id),
  key TEXT NOT NULL,
  value REAL NOT NULL,
  PRIMARY KEY (project_id, key)
);
CREATE TABLE obs_peer (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  name TEXT NOT NULL,
  work_hash_masked TEXT,
  hash_notified_at TEXT,
  cap_min_s REAL,                    -- NULL means the project default (define_coder_cap)
  cap_max_s REAL, idle_alerts INTEGER NOT NULL DEFAULT 0, idle_alert_at TEXT, idle_alert_for TEXT,
  UNIQUE (project_id, name)
);
CREATE TABLE obs_send (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  delegator TEXT NOT NULL,
  peer TEXT NOT NULL,
  ref_count INTEGER NOT NULL,        -- 0 is a delegation with an empty reference list, which is logged and counted per peer
  at TEXT NOT NULL
, box_no INTEGER, box_desc TEXT, group_id INTEGER, requires_no_commits INTEGER NOT NULL DEFAULT 1 CHECK (requires_no_commits IN (0, 1)));
CREATE INDEX obs_send_delegator ON obs_send (project_id, delegator, id);
CREATE INDEX obs_send_peer ON obs_send (project_id, peer, id);
CREATE TABLE obs_assignment (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  send_id INTEGER NOT NULL REFERENCES obs_send(id),
  delegator TEXT NOT NULL,
  peer TEXT NOT NULL,
  doc TEXT NOT NULL,
  uuid TEXT NOT NULL,
  at TEXT NOT NULL,
  matched_read_id INTEGER,           -- set by the first read or verify after the assignment
  superseded_at TEXT,                -- a later assignment of the same passage to the same peer replaced this one
  reminders_sent INTEGER NOT NULL DEFAULT 0,
  last_reminded_at TEXT,
  escalated_at TEXT,                 -- the reminders ran out; the delegator was told
  digested_at TEXT                   -- already listed in a delegator digest
, desrc TEXT);
CREATE INDEX obs_assignment_open ON obs_assignment (project_id, peer, doc, uuid) WHERE matched_read_id IS NULL AND superseded_at IS NULL;
CREATE TABLE obs_read (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  peer TEXT,                         -- NULL: a local read without a work-hash, recorded as activity only
  verb TEXT NOT NULL,                -- read and verify can satisfy an assignment; every other qr command is neutral activity
  doc TEXT,
  uuid TEXT,
  ok INTEGER NOT NULL CHECK (ok IN (0, 1)),
  source TEXT NOT NULL CHECK (source IN ('cloud', 'local')),
  at TEXT NOT NULL,
  matched_assignment_id INTEGER,
  unassigned INTEGER NOT NULL DEFAULT 0 CHECK (unassigned IN (0, 1)),   -- Type I
  delegator TEXT,                    -- the peer's latest delegator, who hears about a Type I
  reported_at TEXT
);
CREATE INDEX obs_read_peer ON obs_read (project_id, peer, id);
CREATE TABLE obs_message (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  coder TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('D', 'C')),
  delegator TEXT NOT NULL,
  at TEXT NOT NULL
, closed INTEGER NOT NULL DEFAULT 1 CHECK (closed IN (0, 1)));
CREATE INDEX obs_message_coder ON obs_message (project_id, coder, id);
CREATE TABLE obs_interval (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  coder TEXT NOT NULL,
  delegator TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('D-C', 'C-C', 'C-D')),
  started_at TEXT NOT NULL,
  ended_at TEXT NOT NULL,
  seconds REAL NOT NULL,
  band TEXT CHECK (band IN ('below', 'in', 'above')),   -- NULL on C-D: the delegator's reaction time is logged, not judged against the coder's band
  early INTEGER NOT NULL DEFAULT 0 CHECK (early IN (0, 1)),
  inhibited INTEGER NOT NULL DEFAULT 0 CHECK (inhibited IN (0, 1))
);
CREATE INDEX obs_interval_coder ON obs_interval (project_id, coder, id);
CREATE TABLE obs_alert (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  rule TEXT NOT NULL,
  delegator TEXT,
  peer TEXT,
  body TEXT NOT NULL,
  at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'cleared')),
  cleared_at TEXT,
  sent_at TEXT,                      -- when it reached the delegator; NULL means not delivered yet
  outcome TEXT CHECK (outcome IN ('corrected', 'ignored'))
, family TEXT CHECK (family IS NULL OR family IN ('CODE', 'TIME', 'DOC')), code TEXT, severity TEXT CHECK (severity IS NULL OR severity IN ('act-now', 'decide', 'note')), action TEXT, fields_json TEXT, acked_at TEXT, ack_reason TEXT, action_taken TEXT);
CREATE INDEX obs_alert_open ON obs_alert (project_id, rule, peer) WHERE status = 'open';
CREATE UNIQUE INDEX project_uuid_unique ON project(uuid);
CREATE TRIGGER project_uuid_required BEFORE INSERT ON project WHEN NEW.uuid IS NULL OR NEW.uuid NOT GLOB '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-*-*-*-*'
BEGIN SELECT RAISE(ABORT, 'project.uuid must be a UUID'); END;
CREATE TRIGGER project_uuid_immutable BEFORE UPDATE OF uuid ON project WHEN OLD.uuid IS NOT NEW.uuid
BEGIN SELECT RAISE(ABORT, 'project.uuid never changes'); END;
CREATE TABLE label (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  name TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 64),
  UNIQUE (project_id, name),
  UNIQUE (id, project_id)
);
CREATE TABLE code_container (
  id INTEGER PRIMARY KEY,
  uuid TEXT NOT NULL UNIQUE,
  project_id INTEGER NOT NULL REFERENCES project(id),
  title TEXT NOT NULL CHECK (length(trim(title)) > 0),
  description TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT 'agent',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (id, project_id)
);
CREATE TABLE code_commit (
  id INTEGER PRIMARY KEY,
  uuid TEXT NOT NULL UNIQUE,
  project_id INTEGER NOT NULL REFERENCES project(id),
  repo_id INTEGER NOT NULL,
  sha TEXT NOT NULL CHECK (length(sha) = 40 AND sha NOT GLOB '*[^0-9a-f]*'),
  subject TEXT NOT NULL DEFAULT '',
  author_session TEXT NOT NULL DEFAULT 'unknown',
  committed_at TEXT NOT NULL,
  merged_into TEXT NOT NULL,
  merged_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  container_id INTEGER NOT NULL,
  FOREIGN KEY (repo_id, project_id) REFERENCES repo(id, project_id),
  FOREIGN KEY (container_id, project_id) REFERENCES code_container(id, project_id),
  UNIQUE (repo_id, sha),
  UNIQUE (id, project_id)
);
CREATE INDEX code_commit_container ON code_commit(container_id);
CREATE TABLE container_move (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  commit_id INTEGER NOT NULL,
  from_container_id INTEGER NOT NULL,
  to_container_id INTEGER NOT NULL,
  reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  CHECK (from_container_id <> to_container_id),
  FOREIGN KEY (commit_id, project_id) REFERENCES code_commit(id, project_id),
  FOREIGN KEY (from_container_id, project_id) REFERENCES code_container(id, project_id),
  FOREIGN KEY (to_container_id, project_id) REFERENCES code_container(id, project_id)
);
CREATE TRIGGER container_move_append_only_update BEFORE UPDATE ON container_move BEGIN SELECT RAISE(ABORT, 'container_move is append-only'); END;
CREATE TABLE review_round (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  commit_id INTEGER NOT NULL,
  round INTEGER NOT NULL CHECK (round >= 1),
  verdict TEXT NOT NULL CHECK (verdict IN ('sent_back', 'accepted')),
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (commit_id, project_id) REFERENCES code_commit(id, project_id),
  UNIQUE (commit_id, round)
);
CREATE UNIQUE INDEX work_graph_uuid_unique ON work_graph(uuid);
CREATE TRIGGER work_graph_uuid_fill AFTER INSERT ON work_graph WHEN NEW.uuid IS NULL BEGIN UPDATE work_graph SET uuid = lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))) WHERE id = NEW.id; END;
CREATE TRIGGER work_graph_uuid_immutable BEFORE UPDATE OF uuid ON work_graph WHEN OLD.uuid IS NOT NULL AND OLD.uuid IS NOT NEW.uuid BEGIN SELECT RAISE(ABORT, 'work_graph.uuid never changes'); END;
CREATE UNIQUE INDEX work_node_uuid_unique ON work_node(uuid);
CREATE TRIGGER work_node_uuid_fill AFTER INSERT ON work_node WHEN NEW.uuid IS NULL BEGIN UPDATE work_node SET uuid = lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))) WHERE id = NEW.id; END;
CREATE TRIGGER work_node_uuid_immutable BEFORE UPDATE OF uuid ON work_node WHEN OLD.uuid IS NOT NULL AND OLD.uuid IS NOT NEW.uuid BEGIN SELECT RAISE(ABORT, 'work_node.uuid never changes'); END;
CREATE UNIQUE INDEX checklist_item_uuid_unique ON checklist_item(uuid);
CREATE TRIGGER checklist_item_uuid_fill AFTER INSERT ON checklist_item WHEN NEW.uuid IS NULL BEGIN UPDATE checklist_item SET uuid = lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))) WHERE id = NEW.id; END;
CREATE TRIGGER checklist_item_uuid_immutable BEFORE UPDATE OF uuid ON checklist_item WHEN OLD.uuid IS NOT NULL AND OLD.uuid IS NOT NEW.uuid BEGIN SELECT RAISE(ABORT, 'checklist_item.uuid never changes'); END;
CREATE UNIQUE INDEX decision_uuid_unique ON decision(uuid);
CREATE TRIGGER decision_uuid_fill AFTER INSERT ON decision WHEN NEW.uuid IS NULL BEGIN UPDATE decision SET uuid = lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))) WHERE id = NEW.id; END;
CREATE UNIQUE INDEX open_decision_uuid_unique ON open_decision(uuid);
CREATE TRIGGER open_decision_uuid_fill AFTER INSERT ON open_decision WHEN NEW.uuid IS NULL BEGIN UPDATE open_decision SET uuid = lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))) WHERE id = NEW.id; END;
CREATE TRIGGER open_decision_uuid_immutable BEFORE UPDATE OF uuid ON open_decision WHEN OLD.uuid IS NOT NULL AND OLD.uuid IS NOT NEW.uuid BEGIN SELECT RAISE(ABORT, 'open_decision.uuid never changes'); END;
CREATE VIEW v_checklist_status AS
SELECT c.id AS checklist_item_id, c.project_id, c.node_id, c.key, c.title,
  (SELECT COUNT(*) FROM evidence e WHERE e.checklist_item_id = c.id) AS evidence_count,
  (SELECT COUNT(*) FROM evidence e WHERE e.checklist_item_id = c.id AND e.result = 'pass') AS pass_count,
  CASE WHEN (SELECT e.result FROM evidence e WHERE e.checklist_item_id = c.id ORDER BY e.id DESC LIMIT 1) = 'pass' THEN 1 ELSE 0 END AS done
FROM checklist_item c;
CREATE UNIQUE INDEX sheet_uuid_unique ON sheet(uuid);
CREATE TRIGGER sheet_uuid_fill AFTER INSERT ON sheet WHEN NEW.uuid IS NULL BEGIN UPDATE sheet SET uuid = lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))) WHERE id = NEW.id; END;
CREATE TRIGGER sheet_uuid_immutable BEFORE UPDATE OF uuid ON sheet WHEN OLD.uuid IS NOT NULL AND OLD.uuid IS NOT NEW.uuid BEGIN SELECT RAISE(ABORT, 'sheet.uuid never changes'); END;
CREATE UNIQUE INDEX plan_item_uuid_unique ON plan_item(uuid);
CREATE TRIGGER plan_item_uuid_fill AFTER INSERT ON plan_item WHEN NEW.uuid IS NULL BEGIN UPDATE plan_item SET uuid = lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))) WHERE id = NEW.id; END;
CREATE TRIGGER plan_item_uuid_immutable BEFORE UPDATE OF uuid ON plan_item WHEN OLD.uuid IS NOT NULL AND OLD.uuid IS NOT NEW.uuid BEGIN SELECT RAISE(ABORT, 'plan_item.uuid never changes'); END;
CREATE TABLE purge_mode (id INTEGER PRIMARY KEY CHECK (id = 1), "on" INTEGER NOT NULL DEFAULT 0 CHECK ("on" IN (0, 1)));
CREATE TRIGGER comment_append_only_delete BEFORE DELETE ON comment
WHEN (SELECT "on" FROM purge_mode) = 0
BEGIN SELECT RAISE(ABORT, 'comment is append-only'); END;
CREATE TRIGGER decision_event_append_only_delete BEFORE DELETE ON decision_event
WHEN (SELECT "on" FROM purge_mode) = 0
BEGIN SELECT RAISE(ABORT, 'decision_event is append-only'); END;
CREATE TRIGGER decision_append_only_delete BEFORE DELETE ON decision
WHEN (SELECT "on" FROM purge_mode) = 0
BEGIN SELECT RAISE(ABORT, 'decision is append-only'); END;
CREATE TRIGGER decision_reply_append_only_delete BEFORE DELETE ON decision_reply
WHEN (SELECT "on" FROM purge_mode) = 0
BEGIN SELECT RAISE(ABORT, 'decision_reply is append-only'); END;
CREATE TRIGGER deadline_append_only_delete BEFORE DELETE ON deadline
WHEN (SELECT "on" FROM purge_mode) = 0
BEGIN SELECT RAISE(ABORT, 'deadline is append-only'); END;
CREATE TRIGGER deadline_alert_append_only_delete BEFORE DELETE ON deadline_alert
WHEN (SELECT "on" FROM purge_mode) = 0
BEGIN SELECT RAISE(ABORT, 'deadline_alert is append-only'); END;
CREATE TRIGGER blocker_no_delete BEFORE DELETE ON blocker
WHEN (SELECT "on" FROM purge_mode) = 0
BEGIN SELECT RAISE(ABORT, 'blocker rows are kept for history'); END;
CREATE TRIGGER node_control_event_no_delete BEFORE DELETE ON node_control_event
WHEN (SELECT "on" FROM purge_mode) = 0
BEGIN SELECT RAISE(ABORT, 'node_control_event is kept for history'); END;
CREATE TRIGGER nudge_no_delete BEFORE DELETE ON nudge
WHEN (SELECT "on" FROM purge_mode) = 0
BEGIN SELECT RAISE(ABORT, 'nudge is kept for history'); END;
CREATE TRIGGER decision_implies_no_delete BEFORE DELETE ON decision_implies
WHEN (SELECT "on" FROM purge_mode) = 0
BEGIN SELECT RAISE(ABORT, 'decision_implies is kept for history'); END;
CREATE TRIGGER attempt_no_delete BEFORE DELETE ON attempt
WHEN (SELECT "on" FROM purge_mode) = 0
BEGIN SELECT RAISE(ABORT, 'attempt is kept for history'); END;
CREATE TRIGGER attempt_entry_no_delete BEFORE DELETE ON attempt_entry
WHEN (SELECT "on" FROM purge_mode) = 0
BEGIN SELECT RAISE(ABORT, 'attempt_entry is kept for history'); END;
CREATE TRIGGER channel_outbox_no_delete BEFORE DELETE ON channel_outbox
WHEN (SELECT "on" FROM purge_mode) = 0
BEGIN SELECT RAISE(ABORT, 'channel_outbox is kept for history'); END;
CREATE TRIGGER log_deletion_no_delete BEFORE DELETE ON log_deletion
WHEN (SELECT "on" FROM purge_mode) = 0
BEGIN SELECT RAISE(ABORT, 'log_deletion is kept for history'); END;
CREATE TRIGGER prompt_template_no_delete BEFORE DELETE ON prompt_template
WHEN (SELECT "on" FROM purge_mode) = 0
BEGIN SELECT RAISE(ABORT, 'retire a prompt instead of deleting it'); END;
CREATE TRIGGER prompt_send_no_delete BEFORE DELETE ON prompt_send
WHEN (SELECT "on" FROM purge_mode) = 0
BEGIN SELECT RAISE(ABORT, 'prompt_send is kept for history'); END;
CREATE TRIGGER optional_event_no_delete BEFORE DELETE ON optional_event
WHEN (SELECT "on" FROM purge_mode) = 0
BEGIN SELECT RAISE(ABORT, 'optional_event is kept for history'); END;
CREATE TRIGGER container_move_append_only_delete BEFORE DELETE ON container_move
WHEN (SELECT "on" FROM purge_mode) = 0
BEGIN SELECT RAISE(ABORT, 'container_move is append-only'); END;
CREATE TRIGGER decision_append_only_update BEFORE UPDATE ON decision
WHEN (NOT (OLD.uuid IS NULL AND NEW.uuid IS NOT NULL AND NEW.key IS OLD.key AND NEW.text IS OLD.text AND NEW.why IS OLD.why AND NEW.improves_id IS OLD.improves_id)) AND (SELECT "on" FROM purge_mode) = 0
BEGIN SELECT RAISE(ABORT, 'decision is immutable: insert a new decision that improves it'); END;
CREATE TRIGGER decision_uuid_immutable BEFORE UPDATE OF uuid ON decision
WHEN (OLD.uuid IS NOT NULL AND OLD.uuid IS NOT NEW.uuid) AND (SELECT "on" FROM purge_mode) = 0
BEGIN SELECT RAISE(ABORT, 'decision.uuid never changes'); END;
CREATE TRIGGER decision_event_append_only_update BEFORE UPDATE ON decision_event
WHEN (SELECT "on" FROM purge_mode) = 0
BEGIN SELECT RAISE(ABORT, 'decision_event is append-only'); END;
CREATE TRIGGER comment_append_only_update BEFORE UPDATE ON comment
WHEN (SELECT "on" FROM purge_mode) = 0
BEGIN SELECT RAISE(ABORT, 'comment is append-only'); END;
CREATE TABLE "human_action" (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  kind TEXT NOT NULL CHECK (kind IN ('reply', 'pause', 'resume', 'reject', 'deadline', 'node_pause', 'node_resume', 'node_block', 'node_unblock', 'nudge', 'log_deleted', 'prompt')),
  decision_event_id INTEGER UNIQUE REFERENCES decision_event (id),
  decision_reply_id INTEGER UNIQUE REFERENCES decision_reply (id),
  deadline_id INTEGER UNIQUE REFERENCES deadline (id),
  node_control_event_id INTEGER UNIQUE REFERENCES node_control_event (id),
  nudge_id INTEGER UNIQUE REFERENCES nudge (id),
  log_deletion_id INTEGER UNIQUE REFERENCES log_deletion (id),
  prompt_send_id INTEGER UNIQUE REFERENCES prompt_send (id),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  acked_at TEXT,
  CHECK ((decision_event_id IS NOT NULL) + (decision_reply_id IS NOT NULL) + (deadline_id IS NOT NULL)
    + (node_control_event_id IS NOT NULL) + (nudge_id IS NOT NULL) + (log_deletion_id IS NOT NULL) + (prompt_send_id IS NOT NULL) = 1),
  CHECK (
    (kind IN ('pause', 'resume', 'reject') AND decision_event_id IS NOT NULL)
    OR (kind = 'reply' AND decision_reply_id IS NOT NULL)
    OR (kind = 'deadline' AND deadline_id IS NOT NULL)
    OR (kind IN ('node_pause', 'node_resume', 'node_block', 'node_unblock') AND node_control_event_id IS NOT NULL)
    OR (kind = 'nudge' AND nudge_id IS NOT NULL)
    OR (kind = 'log_deleted' AND log_deletion_id IS NOT NULL)
    OR (kind = 'prompt' AND prompt_send_id IS NOT NULL)
  ),
  CHECK (acked_at IS NULL OR acked_at >= created_at),
  UNIQUE (id, project_id)
);
CREATE TRIGGER human_action_ack_once BEFORE UPDATE ON human_action
WHEN OLD.acked_at IS NOT NULL
  OR NEW.acked_at IS NULL
  OR NEW.kind <> OLD.kind OR NEW.project_id <> OLD.project_id OR NEW.created_at <> OLD.created_at
BEGIN SELECT RAISE(ABORT, 'a human action can be acknowledged once and nothing else changes'); END;
CREATE TRIGGER human_action_no_delete BEFORE DELETE ON human_action
WHEN (SELECT "on" FROM purge_mode) = 0
BEGIN SELECT RAISE(ABORT, 'human_action is kept for history'); END;
CREATE TABLE "notification" (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  kind TEXT NOT NULL CHECK (kind IN (
    'decision_made', 'decision_changed', 'decision_paused', 'decision_resumed', 'decision_rejected',
    'blocker_opened', 'blocker_closed', 'node_state', 'open_decision', 'human_reply',
    'deadline_set', 'deadline_near', 'deadline_passed', 'priority_set'
  )),
  message TEXT NOT NULL,
  node_id INTEGER,
  decision_id INTEGER,
  blocker_id INTEGER,
  open_decision_id INTEGER,
  deadline_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  FOREIGN KEY (node_id, project_id) REFERENCES work_node (id, project_id),
  FOREIGN KEY (decision_id, project_id) REFERENCES decision (id, project_id),
  FOREIGN KEY (blocker_id, project_id) REFERENCES blocker (id, project_id),
  FOREIGN KEY (open_decision_id, project_id) REFERENCES open_decision (id, project_id),
  FOREIGN KEY (deadline_id, project_id) REFERENCES deadline (id, project_id)
);
CREATE TRIGGER notification_append_only_update BEFORE UPDATE ON notification
WHEN (SELECT "on" FROM purge_mode) = 0
BEGIN SELECT RAISE(ABORT, 'notification is append-only'); END;
CREATE TABLE "commit_code_section" (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  commit_id INTEGER NOT NULL,
  qr_doc TEXT NOT NULL CHECK (length(qr_doc) BETWEEN 1 AND 300),
  qr_uuid TEXT NOT NULL CHECK (length(qr_uuid) BETWEEN 8 AND 64),
  ordinal INTEGER NOT NULL CHECK (ordinal BETWEEN 1 AND 3),    -- at most three per commit
  FOREIGN KEY (commit_id, project_id) REFERENCES code_commit(id, project_id),
  UNIQUE (commit_id, ordinal),
  UNIQUE (commit_id, qr_doc, qr_uuid)
);
CREATE UNIQUE INDEX decision_project_key ON decision (project_id, key);
CREATE TABLE code_attempt (
  read_attempt_id INTEGER PRIMARY KEY,             -- the id the Creator's alert carries and fetch_diagnosis takes
  project_id INTEGER NOT NULL REFERENCES project(id),
  send_id INTEGER NOT NULL REFERENCES obs_send(id),
  peer TEXT NOT NULL,
  delegator TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,                                   -- NULL: the Receiver has not replied yet
  attempt_no INTEGER NOT NULL,                     -- 1, 2, ... per Receiver
  sets_json TEXT NOT NULL DEFAULT '{}',            -- {file: {a: [[s,e]], read: [[s,e]], edit: [[s,e]], whole: 0|1}}
  a_lines INTEGER NOT NULL DEFAULT 0,
  m_lines INTEGER NOT NULL DEFAULT 0,              -- touched and assigned (green)
  x_lines INTEGER NOT NULL DEFAULT 0,              -- touched, not assigned (red)
  u_lines INTEGER NOT NULL DEFAULT 0,              -- assigned, not touched (yellow)
  x_edit_lines INTEGER NOT NULL DEFAULT 0,
  edit_lines INTEGER NOT NULL DEFAULT 0,
  blind_edit_lines INTEGER NOT NULL DEFAULT 0,     -- edited lines never read in this or an earlier interval
  rework_lines INTEGER NOT NULL DEFAULT 0,         -- edited lines that the previous interval edited too
  critical_x_edit_lines INTEGER NOT NULL DEFAULT 0,-- unassigned edits outside test files
  test_touched INTEGER NOT NULL DEFAULT 0,
  signals TEXT NOT NULL DEFAULT '', verdict TEXT NOT NULL DEFAULT 'in_queue' CHECK (verdict IN ('in_queue', 'verified', 'resent')), alert_count INTEGER NOT NULL DEFAULT 0, last_alert_at TEXT, replay_text TEXT, replay_requested_at TEXT, superseded_by INTEGER, decision_reason TEXT, brief_change TEXT CHECK (brief_change IS NULL OR brief_change IN ('none', 'over_assigned', 'under_assigned', 'both')), replay_started_at TEXT, replays INTEGER NOT NULL DEFAULT 0, replay_message TEXT, replay_reason TEXT, replay_brief TEXT, replay_actor TEXT,                -- which touch signals contributed, e.g. 'transcript,qr'
  UNIQUE (send_id)
);
CREATE INDEX code_attempt_peer ON code_attempt (project_id, peer, read_attempt_id);
CREATE TABLE attempt_decision (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL,
  read_attempt_id INTEGER NOT NULL,
  at TEXT NOT NULL,
  actor TEXT NOT NULL CHECK (actor IN ('delegator', 'human', 'system')),
  action TEXT NOT NULL CHECK (action IN ('reject', 'replay', 'amend', 'requeue')),
  reason TEXT,
  brief_change TEXT,
  evidence_json TEXT NOT NULL DEFAULT '{}',
  checked_json TEXT NOT NULL DEFAULT '[]',
  evidence_stale INTEGER NOT NULL DEFAULT 0 CHECK (evidence_stale IN (0, 1))
);
CREATE INDEX attempt_decision_by_attempt ON attempt_decision (project_id, read_attempt_id, id);
CREATE TABLE attempt_correction (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL,
  read_attempt_id INTEGER NOT NULL,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,
  file TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('read', 'edit')),
  ranges_json TEXT NOT NULL,
  reason TEXT NOT NULL
);
CREATE INDEX attempt_correction_by_attempt ON attempt_correction (project_id, read_attempt_id);
CREATE TABLE obs_hold (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('project', 'peer')),
  peer TEXT,
  reason TEXT NOT NULL,
  since TEXT NOT NULL,
  released_at TEXT
);
CREATE INDEX obs_hold_open ON obs_hold (project_id, released_at);
CREATE TABLE "code_attempt_range" (
  read_attempt_id INTEGER NOT NULL REFERENCES code_attempt(read_attempt_id) ON DELETE CASCADE,
  file TEXT NOT NULL CHECK (length(file) > 0),
  kind TEXT NOT NULL CHECK (kind IN ('matched', 'mismatched', 'unread', 'read', 'edit', 'created')),
  start_line INTEGER NOT NULL CHECK (start_line >= 1),
  end_line INTEGER NOT NULL, edit_no INTEGER,
  CHECK (end_line >= start_line)
);
CREATE INDEX code_attempt_range_attempt ON code_attempt_range (read_attempt_id, file, kind);
CREATE TABLE code_attempt_send (
  read_attempt_id INTEGER NOT NULL REFERENCES code_attempt(read_attempt_id) ON DELETE CASCADE,
  send_id INTEGER NOT NULL,
  PRIMARY KEY (read_attempt_id, send_id)
);
CREATE TABLE attempt_replay (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL,
  read_attempt_id INTEGER NOT NULL REFERENCES code_attempt(read_attempt_id) ON DELETE CASCADE,
  no INTEGER NOT NULL CHECK (no >= 0),
  started_at TEXT NOT NULL,
  ended_at TEXT NOT NULL,
  message TEXT,
  reason TEXT,
  brief_change TEXT,
  actor TEXT,
  a_lines INTEGER NOT NULL DEFAULT 0, m_lines INTEGER NOT NULL DEFAULT 0, x_lines INTEGER NOT NULL DEFAULT 0, u_lines INTEGER NOT NULL DEFAULT 0,
  edit_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX attempt_replay_by_attempt ON attempt_replay (project_id, read_attempt_id, no);
CREATE TABLE code_attempt_unlocated (
  id INTEGER PRIMARY KEY,
  read_attempt_id INTEGER NOT NULL REFERENCES code_attempt(read_attempt_id) ON DELETE CASCADE,
  file TEXT NOT NULL CHECK (length(file) > 0),
  lines INTEGER NOT NULL DEFAULT 0,
  reason TEXT NOT NULL CHECK (reason IN ('snippet_not_found', 'file_missing', 'bash_edit'))
);
CREATE INDEX code_attempt_unlocated_attempt ON code_attempt_unlocated (read_attempt_id);
CREATE TABLE code_event (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  read_attempt_id INTEGER NOT NULL REFERENCES code_attempt(read_attempt_id) ON DELETE CASCADE,
  peer TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('landed', 'verified', 'replayed', 'requeued')),
  actor TEXT NOT NULL CHECK (actor IN ('system', 'delegator', 'human')),
  message TEXT NOT NULL,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX code_event_project ON code_event (project_id, id);
CREATE TABLE obs_idle_tracker (
  project_id INTEGER NOT NULL,
  peer       TEXT NOT NULL,
  delegator  TEXT NOT NULL,
  begun      TEXT NOT NULL,                       -- when the delegation opened: a new delegation is a new tracker
  alerts     INTEGER NOT NULL DEFAULT 0 CHECK (alerts >= 0),
  PRIMARY KEY (project_id, peer, delegator, begun)
) WITHOUT ROWID;
CREATE TABLE node_target (
  project_id INTEGER NOT NULL REFERENCES project(id),
  from_node_id INTEGER NOT NULL REFERENCES work_node(id) ON DELETE CASCADE,
  to_node_id INTEGER NOT NULL REFERENCES work_node(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (from_node_id, to_node_id),
  CHECK (from_node_id <> to_node_id)
);
CREATE TABLE ci_job (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project(id),
  runner_id INTEGER NOT NULL REFERENCES ci_runner(id) ON DELETE CASCADE,
  pipeline_id INTEGER REFERENCES ci_pipeline(id) ON DELETE SET NULL,
  stage_id INTEGER REFERENCES ci_stage(id) ON DELETE SET NULL,
  queue TEXT NOT NULL CHECK (queue IN ('ac', 'sd')),
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  sha TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'running', 'success', 'failed', 'oom', 'unreachable')),
  queued_at TEXT,
  started_at TEXT,
  ended_at TEXT,
  seconds INTEGER,
  peak_mb INTEGER,
  oom_kills INTEGER NOT NULL DEFAULT 0 CHECK (oom_kills >= 0),
  reason TEXT NOT NULL DEFAULT '',
  log_path TEXT NOT NULL DEFAULT '',
  progress INTEGER NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
  UNIQUE (project_id, queue, name, sha)
);
CREATE TABLE lab_graph (
  graph_id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('original_idea', 'idea_implementation', 'experiment')),
  loop_budget INTEGER NOT NULL DEFAULT 1 CHECK (loop_budget IN (1, 2, 4)),   -- Research Budget: one, two or four loops (rule R3)
  FOREIGN KEY (graph_id, project_id) REFERENCES work_graph (id, project_id) ON DELETE CASCADE
);
CREATE TABLE lab_node (
  node_id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL,
  kind TEXT NOT NULL DEFAULT 'other' CHECK (kind IN ('experiment', 'other')),
  loop INTEGER NOT NULL DEFAULT 1 CHECK (loop BETWEEN 1 AND 4),
  FOREIGN KEY (node_id, project_id) REFERENCES work_node (id, project_id) ON DELETE CASCADE
);
CREATE TABLE lab_idea (
  node_id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL,
  what TEXT NOT NULL CHECK (length(trim(what)) > 0),
  why TEXT NOT NULL CHECK (length(trim(why)) > 0),
  motivation TEXT NOT NULL CHECK (length(trim(motivation)) > 0),
  FOREIGN KEY (node_id, project_id) REFERENCES work_node (id, project_id) ON DELETE CASCADE
);
CREATE TABLE lab_assignment (
  graph_id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL,
  peer TEXT NOT NULL CHECK (length(trim(peer)) BETWEEN 1 AND 120),
  session_id TEXT,
  folder TEXT CHECK (folder IS NULL OR (folder GLOB '/*' AND folder NOT GLOB '*..*')),
  assigned_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')), graph_version_id INTEGER REFERENCES lab_graph_version (id),
  FOREIGN KEY (graph_id, project_id) REFERENCES work_graph (id, project_id) ON DELETE CASCADE
);
CREATE TRIGGER lab_assignment_kind BEFORE INSERT ON lab_assignment
WHEN (SELECT kind FROM lab_graph WHERE graph_id = NEW.graph_id) IS NOT 'experiment'
BEGIN SELECT RAISE(ABORT, 'a peer is assigned to an Experiment graph only'); END;
CREATE TABLE graph_link (
  project_id INTEGER NOT NULL,
  from_graph_id INTEGER NOT NULL,
  to_graph_id INTEGER NOT NULL,
  note TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 500),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (from_graph_id, to_graph_id),
  CHECK (from_graph_id <> to_graph_id),
  FOREIGN KEY (from_graph_id, project_id) REFERENCES work_graph (id, project_id) ON DELETE CASCADE,
  FOREIGN KEY (to_graph_id, project_id) REFERENCES work_graph (id, project_id) ON DELETE CASCADE
);
CREATE TRIGGER lab_tree_single_parent BEFORE INSERT ON work_edge
WHEN EXISTS (SELECT 1 FROM lab_graph WHERE graph_id = NEW.graph_id)
 AND EXISTS (SELECT 1 FROM work_edge WHERE graph_id = NEW.graph_id AND to_node_id = NEW.to_node_id)
BEGIN SELECT RAISE(ABORT, 'a Laboratory graph is a tree: a node has one parent'); END;
CREATE VIEW v_delegation AS
SELECT s.id AS send_id, s.project_id, s.delegator, s.peer, s.at, s.ref_count,
  (SELECT COUNT(*) FROM obs_assignment a WHERE a.send_id = s.id AND a.superseded_at IS NULL) AS reading_tasks,
  (SELECT COUNT(*) FROM obs_assignment a WHERE a.send_id = s.id AND a.superseded_at IS NULL AND a.matched_read_id IS NOT NULL) AS reading_matched,
  (SELECT COUNT(*) FROM obs_assignment a WHERE a.send_id = s.id AND a.superseded_at IS NULL AND a.matched_read_id IS NULL) AS reading_unread,
  c.read_attempt_id AS attempt_id, c.attempt_no, c.verdict AS attempt_verdict, c.ended_at AS attempt_ended_at,
  COALESCE(c.a_lines, 0) AS a_lines, COALESCE(c.m_lines, 0) AS m_lines, COALESCE(c.x_lines, 0) AS x_lines, COALESCE(c.u_lines, 0) AS u_lines
FROM obs_send s
LEFT JOIN code_attempt c ON c.send_id = s.id;
CREATE TABLE lab_build_plan (
  graph_id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL,
  loop_budget INTEGER NOT NULL DEFAULT 1 CHECK (loop_budget IN (1, 2, 4)),
  FOREIGN KEY (graph_id, project_id) REFERENCES work_graph (id, project_id) ON DELETE CASCADE
);
CREATE TABLE lab_graph_node (
  node_id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL,
  embedded_graph_id INTEGER NOT NULL,
  FOREIGN KEY (node_id, project_id) REFERENCES work_node (id, project_id) ON DELETE CASCADE,
  FOREIGN KEY (embedded_graph_id, project_id) REFERENCES work_graph (id, project_id) ON DELETE CASCADE
);
CREATE TABLE lab_variant (
  node_id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL,
  graph_node_id INTEGER NOT NULL REFERENCES lab_graph_node (node_id) ON DELETE CASCADE,
  invariant TEXT NOT NULL CHECK (length(trim(invariant)) BETWEEN 1 AND 1000), graph_version_id INTEGER REFERENCES lab_graph_version (id),
  FOREIGN KEY (node_id, project_id) REFERENCES work_node (id, project_id) ON DELETE CASCADE
);
CREATE TABLE lab_loop (
  graph_id INTEGER NOT NULL,
  project_id INTEGER NOT NULL,
  loop INTEGER NOT NULL CHECK (loop BETWEEN 1 AND 4),
  description TEXT NOT NULL CHECK (length(trim(description)) BETWEEN 1 AND 600),
  PRIMARY KEY (graph_id, loop),
  FOREIGN KEY (graph_id, project_id) REFERENCES work_graph (id, project_id) ON DELETE CASCADE
);
CREATE TABLE lab_edge_reason (
  graph_id INTEGER NOT NULL,
  from_node_id INTEGER NOT NULL REFERENCES work_node (id) ON DELETE CASCADE,
  to_node_id INTEGER NOT NULL REFERENCES work_node (id) ON DELETE CASCADE,
  reason TEXT NOT NULL CHECK (length(trim(reason)) BETWEEN 1 AND 80),
  PRIMARY KEY (from_node_id, to_node_id)
);
CREATE TABLE lab_graph_budget (
  graph_id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL,
  loop_budget INTEGER NOT NULL DEFAULT 1 CHECK (loop_budget IN (1, 2, 4)),
  FOREIGN KEY (graph_id, project_id) REFERENCES work_graph (id, project_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX lab_assignment_one_graph_per_session ON lab_assignment (project_id, session_id) WHERE session_id IS NOT NULL;
CREATE UNIQUE INDEX lab_assignment_unique_label ON lab_assignment (project_id, peer);
CREATE TRIGGER lab_assignment_needs_session BEFORE INSERT ON lab_assignment
WHEN NEW.session_id IS NULL OR length(trim(NEW.session_id)) = 0
BEGIN SELECT RAISE(ABORT, 'a peer is identified by its research peer session id: assign_peer needs session_id'); END;
CREATE TRIGGER lab_graph_one_parent BEFORE INSERT ON work_edge
WHEN EXISTS (SELECT 1 FROM lab_graph WHERE graph_id = NEW.graph_id)
 AND EXISTS (SELECT 1 FROM work_edge WHERE graph_id = NEW.graph_id AND to_node_id = NEW.to_node_id)
BEGIN SELECT RAISE(ABORT, 'a Laboratory graph is a tree: every node has one parent'); END;
CREATE UNIQUE INDEX obs_alert_one_open_unreachable ON obs_alert (project_id, peer) WHERE rule = 'lab_peer_unreachable' AND status = 'open';
CREATE TRIGGER tick_gate_upstream BEFORE INSERT ON evidence
WHEN NEW.ticked = 1 AND NEW.result = 'pass'
 AND ( EXISTS (SELECT 1 FROM lab_graph lg JOIN work_node nn ON nn.graph_id = lg.graph_id WHERE nn.id = (SELECT node_id FROM checklist_item WHERE id = NEW.checklist_item_id) AND lg.kind IN ('idea_implementation', 'experiment'))
    OR EXISTS (SELECT 1 FROM lab_build_plan bp JOIN work_node nn ON nn.graph_id = bp.graph_id WHERE nn.id = (SELECT node_id FROM checklist_item WHERE id = NEW.checklist_item_id)) )
 AND EXISTS (
   WITH RECURSIVE up(id) AS (
     SELECT from_node_id FROM work_edge WHERE to_node_id = (SELECT node_id FROM checklist_item WHERE id = NEW.checklist_item_id)
     UNION SELECT e.from_node_id FROM work_edge e JOIN up ON e.to_node_id = up.id)
   SELECT 1 FROM up JOIN work_node n ON n.id = up.id
   WHERE n.state <> 'done'
     AND NOT COALESCE((SELECT 1 FROM (SELECT COALESCE((SELECT embedded_graph_id FROM lab_graph_node WHERE node_id = n.id),
                                                    (SELECT gn.embedded_graph_id FROM lab_variant v JOIN lab_graph_node gn ON gn.node_id = v.graph_node_id WHERE v.node_id = n.id)) AS emb) t
                       WHERE t.emb IS NOT NULL AND EXISTS (SELECT 1 FROM work_node w WHERE w.graph_id = t.emb)
                         AND NOT EXISTS (SELECT 1 FROM work_node w WHERE w.graph_id = t.emb AND w.state <> 'done')), 0))
BEGIN SELECT RAISE(ABORT, 'a task cannot be ticked while a node upstream is not finished'); END;
CREATE VIEW lab_node_layer AS
WITH RECURSIVE d(graph_id, node_id, depth) AS (
  SELECT n.graph_id, n.id, 0 FROM work_node n WHERE NOT EXISTS (SELECT 1 FROM work_edge e WHERE e.to_node_id = n.id)
  UNION
  SELECT d.graph_id, e.to_node_id, d.depth + 1 FROM work_edge e JOIN d ON e.from_node_id = d.node_id WHERE d.depth < 60)
SELECT graph_id, node_id, MAX(depth) AS layer FROM d GROUP BY graph_id, node_id;
CREATE VIEW lab_loop_layer_count AS
SELECT l.graph_id, COALESCE(ln.loop, 1) AS loop, COUNT(DISTINCT l.layer) AS layers
FROM lab_node_layer l LEFT JOIN lab_node ln ON ln.node_id = l.node_id
GROUP BY l.graph_id, COALESCE(ln.loop, 1);
CREATE VIEW lab_layer_window AS
SELECT l.graph_id, l.layer / 3 AS win, COUNT(*) AS nodes,
       SUM(CASE WHEN ln.kind = 'experiment' THEN 1 ELSE 0 END) AS experiments,
       (SELECT MAX(m.layer) FROM lab_node_layer m WHERE m.graph_id = l.graph_id) AS depth
FROM lab_node_layer l LEFT JOIN lab_node ln ON ln.node_id = l.node_id
GROUP BY l.graph_id, l.layer / 3;
CREATE VIEW lab_bare_four_path AS
SELECT DISTINCT e1.graph_id
FROM work_edge e1 JOIN work_edge e2 ON e2.from_node_id = e1.to_node_id JOIN work_edge e3 ON e3.from_node_id = e2.to_node_id
WHERE NOT EXISTS (SELECT 1 FROM lab_node x WHERE x.kind = 'experiment' AND x.node_id IN (e1.from_node_id, e1.to_node_id, e2.to_node_id, e3.to_node_id));
CREATE TABLE "lab_reading" (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project (id),
  checklist_item_id INTEGER NOT NULL REFERENCES checklist_item (id) ON DELETE CASCADE,
  node_id INTEGER NOT NULL REFERENCES work_node (id) ON DELETE CASCADE,
  address TEXT NOT NULL CHECK (length(address) BETWEEN 3 AND 500),
  title TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 300),
  added_by TEXT NOT NULL CHECK (length(added_by) BETWEEN 1 AND 120),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  read_at TEXT,
  read_by TEXT,
  UNIQUE (checklist_item_id, address)
);
CREATE INDEX lab_reading_node ON lab_reading (node_id);
CREATE TRIGGER lab_reading_owner_agrees BEFORE INSERT ON lab_reading
WHEN NEW.node_id IS NOT (SELECT node_id FROM checklist_item WHERE id = NEW.checklist_item_id)
BEGIN SELECT RAISE(ABORT, 'a Reading reference belongs to an atomic task: its node must be the node of that task'); END;
CREATE TRIGGER lab_reading_owner_fixed BEFORE UPDATE OF checklist_item_id, node_id ON lab_reading
BEGIN SELECT RAISE(ABORT, 'a Reading reference keeps the atomic task that owns it'); END;
CREATE TABLE action_trace (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project (id),
  node_id INTEGER NOT NULL REFERENCES work_node (id) ON DELETE CASCADE,
  label TEXT NOT NULL CHECK (length(trim(label)) BETWEEN 1 AND 500),
  state TEXT NOT NULL CHECK (state IN ('doing', 'clear', 'pursuit', 'confusing', 'done', 'discarded')),
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
, reason TEXT CHECK (reason IS NULL OR length(reason) <= 1000), reopens_id INTEGER REFERENCES action_trace (id));
CREATE INDEX action_trace_node ON action_trace (node_id, id);
CREATE TABLE action_trace_log (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project (id),
  node_id INTEGER NOT NULL REFERENCES work_node (id) ON DELETE CASCADE,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  summary TEXT NOT NULL DEFAULT '' CHECK (length(summary) <= 500),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')), session_id TEXT CHECK (session_id IS NULL OR length(session_id) BETWEEN 8 AND 80), actions_counted INTEGER CHECK (actions_counted IS NULL OR actions_counted >= 0),
  UNIQUE (node_id, seq)
);
CREATE TABLE action_trace_log_entry (
  log_id INTEGER NOT NULL REFERENCES action_trace_log (id) ON DELETE CASCADE,
  trace_id INTEGER NOT NULL REFERENCES action_trace (id) ON DELETE CASCADE,
  state TEXT NOT NULL CHECK (state IN ('doing', 'clear', 'pursuit', 'confusing', 'done', 'discarded')),
  PRIMARY KEY (log_id, trace_id)
);
CREATE TRIGGER open_decision_worker_asks_creator BEFORE INSERT ON open_decision
WHEN NEW.asked_by <> 'creator' AND NEW.responder <> 'creator'
BEGIN SELECT RAISE(ABORT, 'a Worker session or a research peer peer may only ask the Creator, not the human: set the question to the Creator'); END;
CREATE TRIGGER open_decision_gap_needs_kind BEFORE INSERT ON open_decision
WHEN (NEW.gap_node_id IS NOT NULL OR NEW.gap_note <> '') AND NEW.gap_kind IS NULL
BEGIN SELECT RAISE(ABORT, 'a gap needs its kind: reading or test_report'); END;
CREATE TRIGGER open_decision_no_gap_on_original_idea BEFORE INSERT ON open_decision
WHEN NEW.gap_node_id IS NOT NULL AND EXISTS (SELECT 1 FROM work_node n JOIN lab_graph lg ON lg.graph_id = n.graph_id WHERE n.id = NEW.gap_node_id AND lg.kind = 'original_idea')
BEGIN SELECT RAISE(ABORT, 'an Original-idea graph needs no Reading references, so it raises no gap'); END;
CREATE TRIGGER open_decision_responder_one_way BEFORE UPDATE OF responder ON open_decision
WHEN OLD.responder = 'human' AND NEW.responder <> 'human'
BEGIN SELECT RAISE(ABORT, 'a question handed to the human never goes back to the Creator'); END;
CREATE TRIGGER decision_reply_creator_only_when_addressed BEFORE INSERT ON decision_reply
WHEN NEW.answered_by = 'creator' AND (SELECT responder FROM open_decision WHERE id = NEW.open_decision_id) <> 'creator'
BEGIN SELECT RAISE(ABORT, 'only a question addressed to the Creator can be answered by the Creator'); END;
CREATE TRIGGER decision_reply_human_not_when_creator BEFORE INSERT ON decision_reply
WHEN NEW.answered_by = 'human' AND (SELECT responder FROM open_decision WHERE id = NEW.open_decision_id) = 'creator'
BEGIN SELECT RAISE(ABORT, 'this question is addressed to the Creator: hand it over to the human first'); END;
CREATE VIEW v_open_decision AS
SELECT od.id AS open_decision_id, od.project_id, od.key, od.question, od.multi_select, od.allow_other,
  od.recommended_option_id, od.created_at, od.responder, od.asked_by, od.gap_kind, od.gap_node_id, od.gap_note, od.reopens_id
FROM open_decision od
WHERE NOT EXISTS (SELECT 1 FROM decision_reply r WHERE r.open_decision_id = od.id);
CREATE TABLE lab_reading_gap (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project (id),
  checklist_item_id INTEGER NOT NULL REFERENCES checklist_item (id) ON DELETE CASCADE,
  node_id INTEGER NOT NULL REFERENCES work_node (id) ON DELETE CASCADE,
  title TEXT NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 300),
  added_by TEXT NOT NULL CHECK (length(added_by) BETWEEN 1 AND 120),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  closed_at TEXT,
  filled_by_reading_id INTEGER REFERENCES lab_reading (id) ON DELETE SET NULL,
  CHECK (filled_by_reading_id IS NULL OR closed_at IS NOT NULL)
);
CREATE INDEX lab_reading_gap_item ON lab_reading_gap (checklist_item_id);
CREATE TRIGGER lab_reading_gap_owner_agrees BEFORE INSERT ON lab_reading_gap
WHEN NEW.node_id IS NOT (SELECT node_id FROM checklist_item WHERE id = NEW.checklist_item_id)
BEGIN SELECT RAISE(ABORT, 'a gap belongs to an atomic task: its node must be the node of that task'); END;
CREATE TRIGGER lab_reading_gap_no_original_idea BEFORE INSERT ON lab_reading_gap
WHEN EXISTS (SELECT 1 FROM work_node n JOIN lab_graph lg ON lg.graph_id = n.graph_id WHERE n.id = NEW.node_id AND lg.kind = 'original_idea')
BEGIN SELECT RAISE(ABORT, 'an Original-idea graph needs no Reading references, so it raises no gap'); END;
CREATE TRIGGER lab_reading_gap_owner_fixed BEFORE UPDATE OF checklist_item_id, node_id, title ON lab_reading_gap
BEGIN SELECT RAISE(ABORT, 'a gap keeps its task and its text; close it by filling it'); END;
CREATE TRIGGER lab_variant_no_tasks BEFORE INSERT ON checklist_item
WHEN EXISTS (SELECT 1 FROM lab_variant WHERE node_id = NEW.node_id)
BEGIN SELECT RAISE(ABORT, 'a Variant has no atomic tasks: its conclusions take their place'); END;
CREATE TABLE lab_graph_version (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project (id),
  graph_id INTEGER NOT NULL REFERENCES work_graph (id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version >= 1),
  spec TEXT NOT NULL CHECK (json_valid(spec)),
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
  created_by TEXT NOT NULL CHECK (length(created_by) BETWEEN 1 AND 120),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  UNIQUE (graph_id, version)
);
CREATE TRIGGER lab_graph_version_no_update BEFORE UPDATE ON lab_graph_version
BEGIN SELECT RAISE(ABORT, 'a graph version is never edited: a save writes a new version'); END;
CREATE TRIGGER lab_graph_version_no_delete BEFORE DELETE ON lab_graph_version
WHEN (SELECT "on" FROM purge_mode) = 0
BEGIN SELECT RAISE(ABORT, 'a graph version is never deleted'); END;
CREATE TRIGGER lab_graph_version_experiment_only BEFORE INSERT ON lab_graph_version
WHEN NOT EXISTS (SELECT 1 FROM lab_graph WHERE graph_id = NEW.graph_id AND kind = 'experiment')
BEGIN SELECT RAISE(ABORT, 'versions are kept for Experiment graphs'); END;
CREATE TABLE project_mode (
  project_id INTEGER PRIMARY KEY REFERENCES project (id),
  mode TEXT NOT NULL CHECK (mode IN ('build_plan', 'research', 'execution')),
  changed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  changed_by TEXT NOT NULL CHECK (changed_by IN ('creator', 'human', 'system'))
);
CREATE TABLE system_log (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project (id),
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  kind TEXT NOT NULL CHECK (kind IN ('mode_switch', 'halt', 'resume', 'refusal', 'hook', 'alert', 'note')),
  actor TEXT NOT NULL CHECK (length(actor) BETWEEN 1 AND 120),
  subject TEXT NOT NULL CHECK (length(subject) BETWEEN 1 AND 300),
  detail TEXT NOT NULL DEFAULT '' CHECK (length(detail) <= 4000)
);
CREATE INDEX system_log_project_at ON system_log (project_id, id DESC);
CREATE TRIGGER system_log_no_update BEFORE UPDATE ON system_log BEGIN SELECT RAISE(ABORT, 'the system log is append-only: an entry is never edited'); END;
CREATE TRIGGER system_log_no_delete BEFORE DELETE ON system_log WHEN (SELECT "on" FROM purge_mode) = 0 BEGIN SELECT RAISE(ABORT, 'the system log is append-only: an entry is never deleted'); END;
CREATE TABLE action_trace_transition (
  from_state TEXT NOT NULL CHECK (from_state IN ('confusing', 'clear', 'doing', 'pursuit')),
  to_state TEXT NOT NULL CHECK (to_state IN ('confusing', 'clear', 'doing', 'pursuit', 'done', 'discarded')),
  PRIMARY KEY (from_state, to_state)
);
CREATE TRIGGER action_trace_transition_fixed_update BEFORE UPDATE ON action_trace_transition BEGIN SELECT RAISE(ABORT, 'the transition rules are fixed'); END;
CREATE TRIGGER action_trace_transition_fixed_delete BEFORE DELETE ON action_trace_transition WHEN (SELECT "on" FROM purge_mode) = 0 BEGIN SELECT RAISE(ABORT, 'the transition rules are fixed'); END;
CREATE TRIGGER action_trace_transition_fixed_insert BEFORE INSERT ON action_trace_transition WHEN (SELECT COUNT(*) FROM action_trace_transition) >= 15 BEGIN SELECT RAISE(ABORT, 'the transition rules are fixed'); END;
CREATE TRIGGER action_trace_final BEFORE UPDATE ON action_trace WHEN OLD.state IN ('done', 'discarded') BEGIN SELECT RAISE(ABORT, 'a done or discarded trace is final: reopen it as a new trace'); END;
CREATE TRIGGER action_trace_allowed BEFORE UPDATE OF state ON action_trace WHEN OLD.state <> NEW.state AND OLD.state NOT IN ('done', 'discarded') AND NOT EXISTS (SELECT 1 FROM action_trace_transition t WHERE t.from_state = OLD.state AND t.to_state = NEW.state)
BEGIN SELECT RAISE(ABORT, 'that transition is not allowed: see the rules in report_action_trace (confusing and doing never go straight to pursuit)'); END;
CREATE TRIGGER action_trace_discard_reason BEFORE UPDATE OF state ON action_trace WHEN NEW.state = 'discarded' AND length(trim(coalesce(NEW.reason, ''))) < 15
BEGIN SELECT RAISE(ABORT, 'discarding a trace needs a reason of at least 15 characters'); END;
CREATE TRIGGER action_trace_reopens_final BEFORE INSERT ON action_trace WHEN NEW.reopens_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM action_trace o WHERE o.id = NEW.reopens_id AND o.node_id = NEW.node_id AND o.state IN ('done', 'discarded'))
BEGIN SELECT RAISE(ABORT, 'only a done or discarded trace of this Work item can be reopened (a new trace points at it)'); END;
CREATE TRIGGER action_trace_identity BEFORE UPDATE OF project_id, node_id, label, reopens_id ON action_trace BEGIN SELECT RAISE(ABORT, 'a trace keeps its Work item and its label'); END;
CREATE TABLE stuck_trace (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project (id),
  node_id INTEGER NOT NULL REFERENCES work_node (id) ON DELETE CASCADE,
  trace_id INTEGER NOT NULL UNIQUE REFERENCES action_trace (id) ON DELETE CASCADE,
  log_ids TEXT NOT NULL CHECK (json_valid(log_ids) AND json_array_length(log_ids) = 3),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  resolved_at TEXT,
  CHECK (resolved_at IS NULL OR resolved_at >= created_at)
);
CREATE TRIGGER stuck_trace_once BEFORE UPDATE ON stuck_trace WHEN OLD.resolved_at IS NOT NULL BEGIN SELECT RAISE(ABORT, 'a resolved stuck trace is final'); END;
CREATE TABLE work_delegation (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project (id),
  node_id INTEGER NOT NULL REFERENCES work_node (id) ON DELETE CASCADE,
  session_id TEXT NOT NULL CHECK (length(session_id) BETWEEN 8 AND 80),
  delegated_by TEXT NOT NULL CHECK (length(delegated_by) BETWEEN 1 AND 120),
  delegated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  closed_at TEXT,
  closed_reason TEXT CHECK (closed_reason IS NULL OR closed_reason IN ('done', 'released', 'reassigned')),
  idle_alerted_at TEXT, idle_open_tasks INTEGER,
  CHECK ((closed_at IS NULL) = (closed_reason IS NULL))
);
CREATE UNIQUE INDEX work_delegation_one_open_per_node ON work_delegation (node_id) WHERE closed_at IS NULL;
CREATE UNIQUE INDEX work_delegation_one_open_per_session ON work_delegation (project_id, session_id) WHERE closed_at IS NULL;
CREATE INDEX work_delegation_by_project ON work_delegation (project_id, id);
CREATE TRIGGER work_delegation_final BEFORE UPDATE ON work_delegation
WHEN OLD.closed_at IS NOT NULL OR NEW.node_id <> OLD.node_id OR NEW.session_id <> OLD.session_id OR NEW.delegated_at <> OLD.delegated_at OR NEW.delegated_by <> OLD.delegated_by OR NEW.project_id <> OLD.project_id
BEGIN SELECT RAISE(ABORT, 'a delegation keeps its node, session and time; a closed one is final'); END;
CREATE TRIGGER work_delegation_no_delete BEFORE DELETE ON work_delegation WHEN (SELECT "on" FROM purge_mode) = 0 BEGIN SELECT RAISE(ABORT, 'a delegation is kept for history'); END;
CREATE TRIGGER work_delegation_closes_when_done AFTER UPDATE OF state ON work_node WHEN NEW.state = 'done' AND OLD.state <> 'done'
BEGIN UPDATE work_delegation SET closed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), closed_reason = 'done' WHERE node_id = NEW.id AND closed_at IS NULL; END;
CREATE TABLE worker_grant (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project (id),
  session_id TEXT NOT NULL CHECK (length(session_id) BETWEEN 8 AND 80),
  granted_by TEXT NOT NULL CHECK (granted_by = 'creator'),
  granted_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  revoked_at TEXT
);
CREATE UNIQUE INDEX worker_grant_one_live ON worker_grant (project_id, session_id) WHERE revoked_at IS NULL;
CREATE TRIGGER worker_grant_only_revoke BEFORE UPDATE ON worker_grant
WHEN OLD.revoked_at IS NOT NULL OR NEW.session_id <> OLD.session_id OR NEW.project_id <> OLD.project_id OR NEW.granted_at <> OLD.granted_at OR NEW.revoked_at IS NULL
BEGIN SELECT RAISE(ABORT, 'a grant is only revoked, once'); END;
CREATE TRIGGER worker_grant_no_delete BEFORE DELETE ON worker_grant WHEN (SELECT "on" FROM purge_mode) = 0 BEGIN SELECT RAISE(ABORT, 'a grant is kept for history'); END;
CREATE TABLE peer_search (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project (id),
  session_id TEXT NOT NULL CHECK (length(session_id) BETWEEN 8 AND 80),
  trace_id INTEGER NOT NULL REFERENCES action_trace (id) ON DELETE CASCADE,
  query TEXT NOT NULL CHECK (length(trim(query)) BETWEEN 1 AND 1000),
  content TEXT CHECK (content IS NULL OR length(content) <= 20000),
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX peer_search_by_trace ON peer_search (trace_id, id);
CREATE TRIGGER peer_search_content_once BEFORE UPDATE ON peer_search
WHEN OLD.content IS NOT NULL OR NEW.content IS NULL OR NEW.id <> OLD.id OR NEW.session_id <> OLD.session_id OR NEW.trace_id <> OLD.trace_id OR NEW.query <> OLD.query OR NEW.at <> OLD.at OR NEW.project_id <> OLD.project_id
BEGIN SELECT RAISE(ABORT, 'a recorded web search is final; its content is written once'); END;
CREATE TRIGGER peer_search_no_delete BEFORE DELETE ON peer_search WHEN (SELECT "on" FROM purge_mode) = 0 BEGIN SELECT RAISE(ABORT, 'a recorded web search is never deleted'); END;
CREATE TABLE creator_run (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project (id),
  tmux_name TEXT NOT NULL CHECK (tmux_name NOT GLOB '*[^a-z0-9_-]*' AND length(tmux_name) BETWEEN 3 AND 60),
  folder TEXT NOT NULL CHECK (substr(folder, 1, 1) = '/' AND length(folder) <= 500),
  permission_mode TEXT NOT NULL CHECK (permission_mode IN ('default', 'bypass')),
  started_by TEXT NOT NULL CHECK (started_by = 'human'),
  started_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  bypass_confirmed_at TEXT,
  stopped_at TEXT,
  stop_reason TEXT CHECK (stop_reason IS NULL OR stop_reason IN ('human', 'restart', 'exited')),
  CHECK ((permission_mode = 'bypass') = (bypass_confirmed_at IS NOT NULL)),
  CHECK ((stopped_at IS NULL) = (stop_reason IS NULL))
);
CREATE UNIQUE INDEX creator_run_one_live ON creator_run (project_id) WHERE stopped_at IS NULL;
CREATE TRIGGER creator_run_final BEFORE UPDATE ON creator_run
WHEN OLD.stopped_at IS NOT NULL OR NEW.project_id <> OLD.project_id OR NEW.tmux_name <> OLD.tmux_name OR NEW.folder <> OLD.folder OR NEW.permission_mode <> OLD.permission_mode OR NEW.started_at <> OLD.started_at OR NEW.bypass_confirmed_at IS NOT OLD.bypass_confirmed_at
BEGIN SELECT RAISE(ABORT, 'a run only gets stopped, once; its mode, folder and start never change'); END;
CREATE TRIGGER creator_run_no_delete BEFORE DELETE ON creator_run WHEN (SELECT "on" FROM purge_mode) = 0 BEGIN SELECT RAISE(ABORT, 'a run is kept for history'); END;
CREATE TABLE orchestrator_epoch (
  project_id INTEGER PRIMARY KEY REFERENCES project (id),
  epoch INTEGER NOT NULL CHECK (epoch >= 1),
  claimed_at TEXT NOT NULL
);
CREATE TABLE session_lease (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project (id),
  session_id TEXT NOT NULL CHECK (length(session_id) BETWEEN 8 AND 80 AND session_id NOT GLOB '*[^A-Za-z0-9._-]*'),
  epoch INTEGER NOT NULL CHECK (epoch >= 1),
  issued_at TEXT NOT NULL,
  renewed_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  UNIQUE (project_id, session_id)
);
CREATE TABLE worker_strike (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project (id),
  session_id TEXT NOT NULL CHECK (length(session_id) BETWEEN 8 AND 80),
  kind TEXT NOT NULL CHECK (kind IN ('refused_call', 'no_report', 'idle_ignored')),
  detail TEXT NOT NULL CHECK (length(detail) BETWEEN 1 AND 500),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX worker_strike_by_session ON worker_strike (project_id, session_id, kind, id);
CREATE TRIGGER worker_strike_append_only BEFORE UPDATE ON worker_strike BEGIN SELECT RAISE(ABORT, 'a strike is never edited'); END;
CREATE TRIGGER worker_strike_no_delete BEFORE DELETE ON worker_strike WHEN (SELECT "on" FROM purge_mode) = 0 BEGIN SELECT RAISE(ABORT, 'a strike is kept for history'); END;
CREATE TABLE worker_stop (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project (id),
  session_id TEXT NOT NULL CHECK (length(session_id) BETWEEN 8 AND 80),
  kind TEXT NOT NULL CHECK (kind IN ('refused_call', 'no_report', 'idle_ignored')),
  strikes INTEGER NOT NULL CHECK (strikes >= 1),
  stopped_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  lifted_at TEXT,
  lifted_by TEXT CHECK (lifted_by IS NULL OR lifted_by = 'human'),
  CHECK ((lifted_at IS NULL) = (lifted_by IS NULL))
);
CREATE UNIQUE INDEX worker_stop_one_open ON worker_stop (project_id, session_id) WHERE lifted_at IS NULL;
CREATE TRIGGER worker_stop_only_lift BEFORE UPDATE ON worker_stop
WHEN OLD.lifted_at IS NOT NULL OR NEW.session_id <> OLD.session_id OR NEW.kind <> OLD.kind OR NEW.strikes <> OLD.strikes OR NEW.stopped_at <> OLD.stopped_at OR NEW.lifted_at IS NULL
BEGIN SELECT RAISE(ABORT, 'a stop is only lifted, once'); END;
CREATE TRIGGER worker_stop_no_delete BEFORE DELETE ON worker_stop WHEN (SELECT "on" FROM purge_mode) = 0 BEGIN SELECT RAISE(ABORT, 'a stop is kept for history'); END;
CREATE TRIGGER checklist_item_last_stays BEFORE DELETE ON checklist_item
WHEN (SELECT COUNT(*) FROM checklist_item WHERE node_id = OLD.node_id) = 1 AND EXISTS (SELECT 1 FROM work_node WHERE id = OLD.node_id) AND (SELECT "on" FROM purge_mode) = 0
BEGIN SELECT RAISE(ABORT, 'a Work item must keep at least one atomic task: add another before removing this one, or remove the item'); END;
CREATE TRIGGER work_node_active_needs_a_task BEFORE UPDATE OF state ON work_node
WHEN NEW.state IN ('active', 'done') AND OLD.state IS NOT NEW.state AND NEW.recovery = 0
  AND NOT EXISTS (SELECT 1 FROM lab_graph l WHERE l.graph_id = NEW.graph_id)
  AND NOT EXISTS (SELECT 1 FROM checklist_item c WHERE c.node_id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'a Work item needs at least one atomic task before it can be active or done: add one with upsert_checklist_item first'); END;
CREATE TABLE task_hold (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project (id),
  checklist_item_id INTEGER NOT NULL,
  coder TEXT NOT NULL CHECK (length(coder) BETWEEN 1 AND 200),
  delegator TEXT NOT NULL CHECK (length(delegator) BETWEEN 1 AND 200),
  held_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  released_at TEXT,
  release_reason TEXT CHECK (release_reason IS NULL OR release_reason IN ('closed', 'done', 'stopped')),
  FOREIGN KEY (checklist_item_id, project_id) REFERENCES checklist_item (id, project_id) ON DELETE CASCADE,
  CHECK ((released_at IS NULL) = (release_reason IS NULL))
);
CREATE UNIQUE INDEX task_hold_one_open_per_task ON task_hold (checklist_item_id) WHERE released_at IS NULL;
CREATE INDEX task_hold_by_coder ON task_hold (project_id, coder, released_at);
CREATE TRIGGER task_hold_final BEFORE UPDATE ON task_hold
WHEN OLD.released_at IS NOT NULL OR NEW.checklist_item_id <> OLD.checklist_item_id OR NEW.coder <> OLD.coder OR NEW.delegator <> OLD.delegator OR NEW.held_at <> OLD.held_at OR NEW.project_id <> OLD.project_id
BEGIN SELECT RAISE(ABORT, 'a task hold keeps its task, coder and time; a released one is final'); END;
CREATE TRIGGER tick_gate_own_readings BEFORE INSERT ON evidence
WHEN NEW.ticked = 1 AND NEW.result = 'pass'
 AND EXISTS (SELECT 1 FROM checklist_item c JOIN work_node n ON n.id = c.node_id
             WHERE c.id = NEW.checklist_item_id AND n.recovery = 0
               AND NOT EXISTS (SELECT 1 FROM lab_graph lg WHERE lg.graph_id = n.graph_id AND lg.kind = 'original_idea'))
 AND EXISTS (SELECT 1 FROM lab_reading WHERE checklist_item_id = NEW.checklist_item_id AND read_at IS NULL)
BEGIN SELECT RAISE(ABORT, 'a task cannot be ticked while it has Reading references not read yet'); END;
CREATE TABLE graph_extend (graph_id INTEGER PRIMARY KEY REFERENCES work_graph (id) ON DELETE CASCADE);
CREATE VIEW v_graph_shape AS
WITH RECURSIVE
  und(graph_id, a, b) AS (SELECT graph_id, from_node_id, to_node_id FROM work_edge UNION SELECT graph_id, to_node_id, from_node_id FROM work_edge),
  root(graph_id, node) AS (SELECT graph_id, MIN(id) FROM work_node GROUP BY graph_id),
  reach(graph_id, node) AS (
    SELECT graph_id, node FROM root
    UNION
    SELECT r.graph_id, u.b FROM reach r JOIN und u ON u.graph_id = r.graph_id AND u.a = r.node)
SELECT g.id AS graph_id,
       (SELECT COUNT(*) FROM work_node n WHERE n.graph_id = g.id) AS nodes,
       (SELECT COUNT(*) FROM reach r WHERE r.graph_id = g.id) AS reached,
       COALESCE((SELECT MAX(l.layer) + 1 FROM lab_node_layer l WHERE l.graph_id = g.id), 0) AS levels
FROM work_graph g;
CREATE TRIGGER work_graph_not_born_layered BEFORE INSERT ON work_graph WHEN NEW.layered = 1
BEGIN SELECT RAISE(ABORT, 'a graph is born unlayered: give it its nodes and edges, then it is proven connected and at least three levels deep'); END;
CREATE TRIGGER work_graph_layered_is_proven BEFORE UPDATE OF layered ON work_graph WHEN NEW.layered = 1 AND OLD.layered = 0
BEGIN
  SELECT RAISE(ABORT, 'a graph must have at least 3 nodes, be connected (one component) and be at least three levels deep (the longest path holds three nodes)')
  WHERE NOT EXISTS (SELECT 1 FROM v_graph_shape s WHERE s.graph_id = NEW.id AND s.nodes >= 3 AND s.reached = s.nodes AND s.levels >= 3);
END;
CREATE TRIGGER work_graph_stays_layered BEFORE UPDATE OF layered ON work_graph WHEN OLD.layered = 1 AND NEW.layered = 0 AND (SELECT "on" FROM purge_mode) = 0
BEGIN SELECT RAISE(ABORT, 'a layered graph stays layered'); END;
CREATE TRIGGER work_node_layered_graph_insert BEFORE INSERT ON work_node
WHEN (SELECT layered FROM work_graph WHERE id = NEW.graph_id) = 1 AND NOT EXISTS (SELECT 1 FROM graph_extend WHERE graph_id = NEW.graph_id)
BEGIN SELECT RAISE(ABORT, 'a layered graph takes a new node only together with its edges: use upsert_graph (nodes and edges) or upsert_node with after or before'); END;
CREATE TRIGGER work_edge_layered_delete AFTER DELETE ON work_edge
WHEN (SELECT layered FROM work_graph WHERE id = OLD.graph_id) = 1 AND (SELECT "on" FROM purge_mode) = 0 AND NOT EXISTS (SELECT 1 FROM graph_extend WHERE graph_id = OLD.graph_id)
BEGIN
  SELECT RAISE(ABORT, 'removing this edge would leave the graph disconnected or less than three levels deep')
  WHERE NOT EXISTS (SELECT 1 FROM v_graph_shape s WHERE s.graph_id = OLD.graph_id AND s.reached = s.nodes AND s.levels >= 3);
END;
CREATE TRIGGER work_node_layered_delete AFTER DELETE ON work_node
WHEN (SELECT layered FROM work_graph WHERE id = OLD.graph_id) = 1 AND (SELECT "on" FROM purge_mode) = 0 AND NOT EXISTS (SELECT 1 FROM graph_extend WHERE graph_id = OLD.graph_id)
BEGIN
  SELECT RAISE(ABORT, 'removing this node would leave the graph disconnected or less than three levels deep')
  WHERE NOT EXISTS (SELECT 1 FROM v_graph_shape s WHERE s.graph_id = OLD.graph_id AND s.nodes >= 3 AND s.reached = s.nodes AND s.levels >= 3);
END;
CREATE TRIGGER tick_gate_task_has_reading BEFORE INSERT ON evidence
WHEN NEW.ticked = 1 AND NEW.result = 'pass'
 AND EXISTS (SELECT 1 FROM checklist_item c JOIN work_node n ON n.id = c.node_id
             WHERE c.id = NEW.checklist_item_id AND n.recovery = 0
               AND NOT EXISTS (SELECT 1 FROM lab_graph lg WHERE lg.graph_id = n.graph_id AND lg.kind = 'original_idea'))
 AND NOT EXISTS (SELECT 1 FROM lab_reading WHERE checklist_item_id = NEW.checklist_item_id)
BEGIN SELECT RAISE(ABORT, 'a task cannot be ticked without a Reading reference of its own'); END;
CREATE TRIGGER work_node_done_clears_soon AFTER UPDATE OF state ON work_node WHEN NEW.state = 'done' AND NEW.soon_reason IS NOT NULL
BEGIN UPDATE work_node SET soon_reason = NULL WHERE id = NEW.id; END;
CREATE VIEW v_node_soon AS
SELECT n.id AS node_id, n.project_id,
  CASE
    WHEN n.state = 'done' THEN NULL
    WHEN n.soon_reason IS NOT NULL THEN n.soon_reason
    WHEN (SELECT COUNT(*) FROM blocker b WHERE b.node_id = n.id AND b.closed_at IS NULL) = 1
     AND (SELECT COUNT(*) FROM blocker b WHERE b.node_id = n.id AND b.closed_at IS NULL AND b.kind IN ('ci', 'external')) = 1
     AND (SELECT COUNT(*) FROM checklist_item c WHERE c.node_id = n.id) > 0
     AND (SELECT COUNT(*) FROM v_checklist_status s WHERE s.node_id = n.id AND s.done = 0) <= 1
    THEN (SELECT 'one more ' || b.kind || ' settles: ' || b.reason FROM blocker b WHERE b.node_id = n.id AND b.closed_at IS NULL)
  END AS reason
FROM work_node n;
CREATE VIEW v_node_percent_soon AS
SELECT np.node_id, np.project_id, np.graph_id, CASE WHEN s.reason IS NOT NULL THEN 100.0 ELSE np.percent END AS percent, s.reason AS soon_reason
FROM v_node_percent np JOIN v_node_soon s ON s.node_id = np.node_id;
CREATE VIEW v_graph_progress_soon AS
SELECT g.id AS work_graph_id, g.project_id,
  CASE WHEN COUNT(np.node_id) = 0 THEN 0.0 ELSE ROUND(AVG(np.percent), 1) END AS percent
FROM work_graph g LEFT JOIN v_node_percent_soon np ON np.graph_id = g.id GROUP BY g.id;
CREATE VIEW v_plan_progress_soon AS
SELECT p.id AS plan_item_id, p.project_id, p.weight,
  (SELECT COUNT(*) FROM plan_item_graph pg JOIN work_node n ON n.graph_id = pg.work_graph_id WHERE pg.plan_item_id = p.id AND n.id NOT IN (SELECT node_id FROM v_optional_queue)) AS node_count,
  (SELECT COUNT(*) FROM plan_item_graph pg JOIN work_node n ON n.graph_id = pg.work_graph_id WHERE pg.plan_item_id = p.id AND n.id IN (SELECT node_id FROM v_optional_queue)) AS optional_count,
  (SELECT CASE WHEN COUNT(*) = 0 THEN 0.0 ELSE ROUND(AVG(np.percent), 1) END
     FROM plan_item_graph pg JOIN work_node n ON n.graph_id = pg.work_graph_id JOIN v_node_percent_soon np ON np.node_id = n.id
     WHERE pg.plan_item_id = p.id AND n.id NOT IN (SELECT node_id FROM v_optional_queue)) AS percent
FROM plan_item p;
CREATE VIEW v_sheet_plan_soon AS
SELECT s.id AS sheet_id, s.project_id, p.id AS plan_item_id, p.weight,
  (SELECT AVG(np.percent) FROM plan_item_graph pg JOIN work_node n ON n.graph_id = pg.work_graph_id JOIN v_node_percent_soon np ON np.node_id = n.id
   WHERE pg.plan_item_id = p.id AND n.id NOT IN (SELECT node_id FROM v_optional_queue)
     AND (NOT EXISTS (SELECT 1 FROM sheet_graph x WHERE x.sheet_id = s.id) OR n.graph_id IN (SELECT work_graph_id FROM sheet_graph x WHERE x.sheet_id = s.id))) AS percent
FROM sheet s JOIN plan_item p ON p.project_id = s.project_id;
CREATE VIEW v_sheet_progress_soon AS
SELECT s.id AS sheet_id, s.project_id,
  COALESCE((SELECT CASE WHEN SUM(sp.weight) = 0 THEN 0.0 ELSE ROUND(SUM(sp.weight * sp.percent) * 1.0 / SUM(sp.weight), 1) END FROM v_sheet_plan_soon sp WHERE sp.sheet_id = s.id AND sp.percent IS NOT NULL), 0.0) AS percent
FROM sheet s;
CREATE TABLE reading_attempt (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project (id),
  reading_id INTEGER NOT NULL REFERENCES lab_reading (id) ON DELETE CASCADE,
  reader TEXT NOT NULL CHECK (length(reader) BETWEEN 1 AND 120),
  state TEXT NOT NULL CHECK (state IN ('read', 'obsolete')),
  at TEXT NOT NULL,
  UNIQUE (reading_id, reader)
);
CREATE INDEX reading_attempt_by_reader ON reading_attempt (project_id, reader);
CREATE TABLE delegation_pass (
  send_id INTEGER PRIMARY KEY REFERENCES obs_send(id),
  project_id INTEGER NOT NULL REFERENCES project(id),
  delegator TEXT NOT NULL,
  peer TEXT NOT NULL,
  granted_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  closed_at TEXT,
  closed_reason TEXT CHECK (closed_reason IS NULL OR closed_reason IN ('all-read', 'closed', 'expired'))
);
CREATE INDEX delegation_pass_open ON delegation_pass (project_id, peer) WHERE closed_at IS NULL;
CREATE INDEX delegation_pass_by_peer ON delegation_pass (project_id, peer, send_id);
CREATE TABLE pass_source (
  send_id INTEGER NOT NULL REFERENCES delegation_pass(send_id),
  source TEXT NOT NULL,            -- the DOC of the extractions: the original source they were cut from
  loaded_at TEXT,                  -- set when fetch_original_source_content made the link for the peer
  PRIMARY KEY (send_id, source)
);
CREATE TABLE human_reference_intent (
  label TEXT PRIMARY KEY CHECK (length(label) BETWEEN 1 AND 40)
);
CREATE TABLE human_reference (
  id INTEGER PRIMARY KEY,
  uuid TEXT NOT NULL UNIQUE CHECK (length(uuid) = 36),
  project_id INTEGER NOT NULL REFERENCES project (id),
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  intent TEXT REFERENCES human_reference_intent (label),            -- NULL = no intent chosen
  comment TEXT NOT NULL CHECK (length(comment) BETWEEN 20 AND 1200),  -- 20 to 90 words, counted by the store; fixed once written
  snapshot TEXT NOT NULL CHECK (length(snapshot) BETWEEN 1 AND 200000), -- the frozen text of the pick, as shown when it was picked
  items_json TEXT NOT NULL CHECK (json_valid(items_json) AND json_type(items_json) = 'array' AND json_array_length(items_json) >= 1),
  details_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(details_json) AND json_type(details_json) = 'object'),
  kept_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(kept_json) AND json_type(kept_json) = 'array'),   -- editable: the indexes of items kept
  stats_window_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(stats_window_json) AND json_type(stats_window_json) = 'object'),   -- editable
  source_surface TEXT NOT NULL CHECK (source_surface GLOB '[a-z]*' AND length(source_surface) BETWEEN 1 AND 40 AND source_surface NOT GLOB '*[^a-z0-9-]*'),
  picked_at TEXT NOT NULL,
  qr_doc TEXT,                                                        -- the by-human system's document and extraction, once registered
  qr_uuid TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT
, addins_json TEXT NOT NULL DEFAULT '[]');
CREATE INDEX human_reference_by_project ON human_reference (project_id, picked_at);
CREATE TRIGGER human_reference_fixed BEFORE UPDATE ON human_reference
WHEN NEW.comment IS NOT OLD.comment OR NEW.snapshot IS NOT OLD.snapshot OR NEW.items_json IS NOT OLD.items_json OR NEW.details_json IS NOT OLD.details_json
  OR NEW.source_surface IS NOT OLD.source_surface OR NEW.picked_at IS NOT OLD.picked_at OR NEW.uuid IS NOT OLD.uuid OR NEW.project_id IS NOT OLD.project_id
  OR (OLD.qr_doc IS NOT NULL AND (NEW.qr_doc IS NOT OLD.qr_doc OR NEW.qr_uuid IS NOT OLD.qr_uuid))
BEGIN SELECT RAISE(ABORT, 'a human reference keeps its comment, snapshot, items, surface, pick time and qr address; only title, intent, kept items and the stats window change'); END;
CREATE TABLE human_reference_push (
  id INTEGER PRIMARY KEY,
  reference_id INTEGER NOT NULL REFERENCES human_reference (id) ON DELETE CASCADE,
  pressed_at TEXT NOT NULL,
  clarification TEXT NOT NULL DEFAULT '' CHECK (length(clarification) <= 1200),
  words INTEGER NOT NULL CHECK (words >= 0),
  result TEXT NOT NULL CHECK (result IN ('sent', 'cancelled')),
  reason TEXT NOT NULL DEFAULT '' CHECK (length(reason) <= 300),
  delivered_to TEXT,                                                  -- the Creator's name when sent
  CHECK (result = 'cancelled' OR (words BETWEEN 20 AND 90 AND delivered_to IS NOT NULL))
);
CREATE INDEX human_reference_push_by_ref ON human_reference_push (reference_id, pressed_at);
CREATE TRIGGER human_reference_push_frozen BEFORE UPDATE ON human_reference_push
BEGIN SELECT RAISE(ABORT, 'a push attempt is a record of a press and is never changed'); END;
CREATE VIEW lab_graph_depth AS SELECT graph_id, MAX(layer) + 1 AS depth FROM lab_node_layer GROUP BY graph_id;
CREATE TRIGGER layer_rules_on_edge AFTER INSERT ON work_edge
BEGIN
  SELECT RAISE(ABORT, 'three-level rule R3: a loop may span at most 4 layers, so a graph has at most 4 layers for each loop of its budget; the graph may not grow')
   WHERE EXISTS (SELECT 1 FROM lab_graph_cap WHERE graph_id = NEW.graph_id AND depth > cap);
  SELECT RAISE(ABORT, 'three-level rule R2: every path of four nodes needs an Experiment node; the graph may not grow')
   WHERE (EXISTS (SELECT 1 FROM lab_graph WHERE graph_id = NEW.graph_id AND kind IN ('idea_implementation', 'experiment')) OR EXISTS (SELECT 1 FROM lab_build_plan WHERE graph_id = NEW.graph_id))
     AND EXISTS (SELECT 1 FROM lab_bare_four_path WHERE graph_id = NEW.graph_id);
  SELECT RAISE(ABORT, 'three-level rule R1: at least one third of the nodes in every closed window of three layers must be Experiment nodes; the graph may not grow')
   WHERE (EXISTS (SELECT 1 FROM lab_graph WHERE graph_id = NEW.graph_id AND kind = 'idea_implementation') OR EXISTS (SELECT 1 FROM lab_build_plan WHERE graph_id = NEW.graph_id))
     AND EXISTS (SELECT 1 FROM lab_layer_window WHERE graph_id = NEW.graph_id AND win * 3 + 2 < depth AND experiments * 3 < nodes);
END;
CREATE TRIGGER layer_rules_on_kind_insert AFTER INSERT ON lab_graph
BEGIN
  SELECT RAISE(ABORT, 'three-level rule R3: a loop may span at most 4 layers; the graph cannot be given that kind')
   WHERE EXISTS (SELECT 1 FROM lab_graph_cap WHERE graph_id = NEW.graph_id AND depth > cap);
  SELECT RAISE(ABORT, 'three-level rule R2: every path of four nodes needs an Experiment node; the graph cannot be given that kind')
   WHERE NEW.kind IN ('idea_implementation', 'experiment') AND EXISTS (SELECT 1 FROM lab_bare_four_path WHERE graph_id = NEW.graph_id);
  SELECT RAISE(ABORT, 'three-level rule R1: at least one third of the nodes in every closed window of three layers must be Experiment nodes; the graph cannot be given that kind')
   WHERE NEW.kind = 'idea_implementation' AND EXISTS (SELECT 1 FROM lab_layer_window WHERE graph_id = NEW.graph_id AND win * 3 + 2 < depth AND experiments * 3 < nodes);
END;
CREATE TRIGGER layer_rules_on_kind_update AFTER UPDATE OF kind ON lab_graph
BEGIN
  SELECT RAISE(ABORT, 'three-level rule R3: a loop may span at most 4 layers; the graph cannot be given that kind')
   WHERE EXISTS (SELECT 1 FROM lab_graph_cap WHERE graph_id = NEW.graph_id AND depth > cap);
  SELECT RAISE(ABORT, 'three-level rule R2: every path of four nodes needs an Experiment node; the graph cannot be given that kind')
   WHERE NEW.kind IN ('idea_implementation', 'experiment') AND EXISTS (SELECT 1 FROM lab_bare_four_path WHERE graph_id = NEW.graph_id);
  SELECT RAISE(ABORT, 'three-level rule R1: at least one third of the nodes in every closed window of three layers must be Experiment nodes; the graph cannot be given that kind')
   WHERE NEW.kind = 'idea_implementation' AND EXISTS (SELECT 1 FROM lab_layer_window WHERE graph_id = NEW.graph_id AND win * 3 + 2 < depth AND experiments * 3 < nodes);
END;
CREATE TRIGGER layer_rules_on_build_plan AFTER INSERT ON lab_build_plan
BEGIN
  SELECT RAISE(ABORT, 'three-level rule R3: a loop may span at most 4 layers; the graph cannot be made a Build plan')
   WHERE EXISTS (SELECT 1 FROM lab_graph_cap WHERE graph_id = NEW.graph_id AND depth > cap);
  SELECT RAISE(ABORT, 'three-level rule R2: every path of four nodes needs an Experiment node; the graph cannot be made a Build plan')
   WHERE EXISTS (SELECT 1 FROM lab_bare_four_path WHERE graph_id = NEW.graph_id);
  SELECT RAISE(ABORT, 'three-level rule R1: at least one third of the nodes in every closed window of three layers must be Experiment nodes; the graph cannot be made a Build plan')
   WHERE EXISTS (SELECT 1 FROM lab_layer_window WHERE graph_id = NEW.graph_id AND win * 3 + 2 < depth AND experiments * 3 < nodes);
END;
CREATE TRIGGER layer_cap_on_edge_update AFTER UPDATE OF graph_id, from_node_id, to_node_id ON work_edge
BEGIN
  SELECT RAISE(ABORT, 'three-level rule R3: a loop may span at most 4 layers; this change is refused')
   WHERE EXISTS (SELECT 1 FROM lab_graph_cap WHERE graph_id IN (NEW.graph_id, OLD.graph_id) AND depth > cap);
END;
CREATE TRIGGER layer_cap_on_budget_graph AFTER UPDATE OF loop_budget ON lab_graph
BEGIN
  SELECT RAISE(ABORT, 'three-level rule R3: the graph has more layers than 4 for each loop of that budget; the budget cannot be lowered') WHERE EXISTS (SELECT 1 FROM lab_graph_cap WHERE graph_id = NEW.graph_id AND depth > cap);
END;
CREATE TRIGGER layer_cap_on_budget_plan AFTER UPDATE OF loop_budget ON lab_build_plan
BEGIN
  SELECT RAISE(ABORT, 'three-level rule R3: the graph has more layers than 4 for each loop of that budget; the budget cannot be lowered') WHERE EXISTS (SELECT 1 FROM lab_graph_cap WHERE graph_id = NEW.graph_id AND depth > cap);
END;
CREATE TRIGGER layer_cap_on_budget_plain AFTER UPDATE OF loop_budget ON lab_graph_budget
BEGIN
  SELECT RAISE(ABORT, 'three-level rule R3: the graph has more layers than 4 for each loop of that budget; the budget cannot be lowered') WHERE EXISTS (SELECT 1 FROM lab_graph_cap WHERE graph_id = NEW.graph_id AND depth > cap);
END;
CREATE TRIGGER branch_limits_on_edge AFTER INSERT ON work_edge
BEGIN
  SELECT RAISE(ABORT, 'branch rule R5: a node branches to at most 3 nodes')
   WHERE (SELECT COUNT(*) FROM work_edge WHERE graph_id = NEW.graph_id AND from_node_id = NEW.from_node_id) > 3;
  SELECT RAISE(ABORT, 'branch rule R5: a node is pointed to by at most 4 nodes')
   WHERE (SELECT COUNT(*) FROM work_edge WHERE graph_id = NEW.graph_id AND to_node_id = NEW.to_node_id) > 4;
END;
CREATE TRIGGER branch_limits_on_edge_update AFTER UPDATE OF graph_id, from_node_id, to_node_id ON work_edge
BEGIN
  SELECT RAISE(ABORT, 'branch rule R5: a node branches to at most 3 nodes')
   WHERE (SELECT COUNT(*) FROM work_edge WHERE graph_id = NEW.graph_id AND from_node_id = NEW.from_node_id) > 3;
  SELECT RAISE(ABORT, 'branch rule R5: a node is pointed to by at most 4 nodes')
   WHERE (SELECT COUNT(*) FROM work_edge WHERE graph_id = NEW.graph_id AND to_node_id = NEW.to_node_id) > 4;
END;
CREATE TABLE edge_gate (
  id INTEGER PRIMARY KEY,
  graph_id INTEGER NOT NULL,
  from_node_id INTEGER NOT NULL,
  to_node_id INTEGER NOT NULL,
  phase TEXT NOT NULL DEFAULT 'live' CHECK (phase IN ('live', 'post_live')),
  rule TEXT NOT NULL CHECK (length(trim(rule)) > 0),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX edge_gate_edge ON edge_gate (graph_id, from_node_id, to_node_id);
CREATE TABLE edge_gate_item (
  gate_id INTEGER NOT NULL REFERENCES edge_gate (id) ON DELETE CASCADE,
  checklist_item_id INTEGER NOT NULL REFERENCES checklist_item (id) ON DELETE CASCADE,
  PRIMARY KEY (gate_id, checklist_item_id)
);
CREATE INDEX edge_gate_item_task ON edge_gate_item (checklist_item_id);
CREATE TRIGGER edge_gate_cleanup AFTER DELETE ON work_edge
BEGIN DELETE FROM edge_gate WHERE graph_id = OLD.graph_id AND from_node_id = OLD.from_node_id AND to_node_id = OLD.to_node_id; END;
CREATE VIEW v_gate_blocks_nobody AS
SELECT g.id AS gate_id, g.graph_id, g.from_node_id, g.to_node_id FROM edge_gate g WHERE NOT EXISTS (SELECT 1 FROM edge_gate_item i WHERE i.gate_id = g.id);
CREATE VIEW v_edge_without_gate AS
SELECT e.graph_id, e.from_node_id, e.to_node_id FROM work_edge e
WHERE NOT EXISTS (SELECT 1 FROM edge_gate g WHERE g.graph_id = e.graph_id AND g.from_node_id = e.from_node_id AND g.to_node_id = e.to_node_id)
  AND (SELECT strict_edges FROM project LIMIT 1) = 1;
CREATE TRIGGER edge_gate_item_is_a_task_of_the_target BEFORE INSERT ON edge_gate_item
WHEN NOT EXISTS (SELECT 1 FROM edge_gate g JOIN checklist_item c ON c.node_id = g.to_node_id WHERE g.id = NEW.gate_id AND c.id = NEW.checklist_item_id)
BEGIN SELECT RAISE(ABORT, 'a gate is routed only to atomic tasks of the node its edge points to'); END;
CREATE TRIGGER edge_gate_rule_not_blank BEFORE UPDATE OF rule ON edge_gate
WHEN length(trim(NEW.rule)) = 0
BEGIN SELECT RAISE(ABORT, 'a gate keeps a rule: a blank rule would constrain nothing'); END;
CREATE TABLE code_diff (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL,
  node_id INTEGER NOT NULL REFERENCES work_node (id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  min_lines INTEGER NOT NULL DEFAULT 20 CHECK (min_lines BETWEEN 1 AND 20),   -- the lower bound is min(min_lines, the commit's total lines); the git gate applies it
  UNIQUE (node_id, name)
);
CREATE TABLE code_diff_split (
  id INTEGER PRIMARY KEY,
  code_diff_id INTEGER NOT NULL REFERENCES code_diff (id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  paths TEXT NOT NULL CHECK (length(trim(paths)) > 2),   -- JSON array of path globs the split covers
  rule TEXT NOT NULL CHECK (length(trim(rule)) > 0),     -- the Rule configuration this split is routed to
  UNIQUE (code_diff_id, name)
);
CREATE TRIGGER code_diff_max_three BEFORE INSERT ON code_diff
WHEN (SELECT COUNT(*) FROM code_diff WHERE node_id = NEW.node_id) >= 3
BEGIN SELECT RAISE(ABORT, 'a Work node holds at most three Code Diffs'); END;
CREATE TABLE node_details_token (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL,
  node_id INTEGER NOT NULL REFERENCES work_node (id) ON DELETE CASCADE,
  session_id TEXT NOT NULL CHECK (length(session_id) >= 8),
  token TEXT NOT NULL UNIQUE,
  scope_hash TEXT NOT NULL,
  issued_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  expires_at TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX node_details_token_live ON node_details_token (node_id, session_id);
CREATE TABLE decision_node (
  node_id INTEGER PRIMARY KEY REFERENCES work_node (id) ON DELETE CASCADE,
  project_id INTEGER NOT NULL,
  marked_by TEXT NOT NULL DEFAULT '',
  marked_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE TABLE reading_expiry (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project (id),
  attempt_id INTEGER NOT NULL REFERENCES reading_attempt (id) ON DELETE CASCADE,
  reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 64),
  detail TEXT NOT NULL DEFAULT '' CHECK (length(detail) <= 300),
  at TEXT NOT NULL
);
CREATE INDEX reading_expiry_by_attempt ON reading_expiry (attempt_id);
CREATE TABLE node_details_seen (
  project_id INTEGER NOT NULL REFERENCES project (id),
  node_id INTEGER NOT NULL REFERENCES work_node (id) ON DELETE CASCADE,
  session_id TEXT NOT NULL CHECK (length(session_id) >= 8),
  edge_key TEXT NOT NULL CHECK (length(edge_key) BETWEEN 3 AND 200),
  hash TEXT NOT NULL,
  seen_at TEXT NOT NULL,
  PRIMARY KEY (node_id, session_id, edge_key)
);
CREATE VIEW lab_graph_cap AS
SELECT d.graph_id, d.depth,
       COALESCE((SELECT p.loop_layer_cap FROM work_graph wg JOIN project p ON p.id = wg.project_id WHERE wg.id = d.graph_id), 4)
       * COALESCE((SELECT loop_budget FROM lab_graph WHERE graph_id = d.graph_id), (SELECT loop_budget FROM lab_build_plan WHERE graph_id = d.graph_id), (SELECT loop_budget FROM lab_graph_budget WHERE graph_id = d.graph_id), 1) AS cap
FROM lab_graph_depth d;
CREATE TRIGGER project_loop_cap_lowered AFTER UPDATE OF loop_layer_cap ON project
BEGIN
  SELECT RAISE(ABORT, 'three-level rule R3: a graph of this project is deeper than the new loop cap allows at its budget; the cap cannot be lowered')
   WHERE EXISTS (SELECT 1 FROM lab_graph_cap c JOIN work_graph g ON g.id = c.graph_id WHERE g.project_id = NEW.id AND c.depth > c.cap);
END;
CREATE TABLE web_picture (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project (id),
  source_doc TEXT NOT NULL CHECK (length(source_doc) BETWEEN 1 AND 300),
  page_url TEXT NOT NULL CHECK (page_url LIKE 'https://%' AND length(page_url) <= 2000),
  img_address TEXT NOT NULL CHECK (length(img_address) BETWEEN 1 AND 2000),
  found_as TEXT NOT NULL CHECK (found_as IN ('img-src', 'img-srcset', 'img-data-src', 'img-data-srcset', 'picture-source', 'noscript-img', 'og-image', 'link-image-src')),
  fetched_url TEXT NOT NULL CHECK (fetched_url LIKE 'https://%' AND length(fetched_url) <= 2000),
  alt TEXT NOT NULL DEFAULT '' CHECK (length(alt) <= 1000),
  snapshot TEXT NOT NULL CHECK (length(snapshot) BETWEEN 1 AND 1000),
  media_type TEXT NOT NULL CHECK (media_type IN ('image/png', 'image/jpeg', 'image/gif', 'image/webp')),
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
  bytes INTEGER NOT NULL CHECK (bytes > 0),
  width INTEGER NOT NULL CHECK (width > 0),
  height INTEGER NOT NULL CHECK (height > 0),
  added_by TEXT NOT NULL CHECK (length(added_by) BETWEEN 1 AND 120),
  fetched_at TEXT NOT NULL,
  UNIQUE (project_id, source_doc, sha256)
);
CREATE INDEX web_picture_by_source ON web_picture (source_doc);
CREATE TABLE source_read (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project (id),
  reader TEXT NOT NULL CHECK (length(reader) BETWEEN 1 AND 120),
  source_doc TEXT NOT NULL CHECK (length(source_doc) BETWEEN 1 AND 300),
  context_kind TEXT NOT NULL CHECK (context_kind IN ('human-prompt', 'human-interview', 'web')),
  context_address TEXT NOT NULL CHECK (length(context_address) BETWEEN 3 AND 2000),
  first_ref TEXT NOT NULL CHECK (length(first_ref) BETWEEN 3 AND 300),
  pictures INTEGER NOT NULL CHECK (pictures >= 0),
  state TEXT NOT NULL CHECK (state IN ('read', 'obsolete')),
  at TEXT NOT NULL,
  UNIQUE (project_id, reader, source_doc)
);
CREATE TABLE picture_duty (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project (id),
  reader TEXT NOT NULL CHECK (length(reader) BETWEEN 1 AND 120),
  source_doc TEXT NOT NULL CHECK (length(source_doc) BETWEEN 1 AND 300),
  ref TEXT NOT NULL CHECK (length(ref) BETWEEN 3 AND 300),
  context_kind TEXT NOT NULL CHECK (context_kind IN ('human-prompt', 'human-interview', 'web')),
  context_address TEXT NOT NULL CHECK (length(context_address) BETWEEN 3 AND 2000),
  label TEXT NOT NULL CHECK (length(label) BETWEEN 1 AND 300),
  origin TEXT NOT NULL CHECK (length(origin) BETWEEN 2 AND 2000),
  media_type TEXT NOT NULL CHECK (media_type IN ('image/png', 'image/jpeg', 'image/gif', 'image/webp')),
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64),
  bytes INTEGER NOT NULL CHECK (bytes > 0),
  state TEXT NOT NULL CHECK (state IN ('due', 'copied', 'read', 'obsolete')),
  path TEXT CHECK (path IS NULL OR length(path) BETWEEN 1 AND 1000),
  at TEXT NOT NULL,
  CHECK (state IN ('due', 'obsolete') OR path IS NOT NULL),
  UNIQUE (project_id, reader, sha256)
);
CREATE INDEX picture_duty_by_reader ON picture_duty (project_id, reader, state);
CREATE TRIGGER lab_reading_one_per_node_strict BEFORE INSERT ON lab_reading
WHEN (SELECT strict_edges FROM project WHERE id = NEW.project_id) = 1
  AND EXISTS (SELECT 1 FROM lab_reading r JOIN checklist_item c ON c.id = r.checklist_item_id
              WHERE r.project_id = NEW.project_id AND r.address = NEW.address AND r.checklist_item_id <> NEW.checklist_item_id
                AND c.node_id = (SELECT node_id FROM checklist_item WHERE id = NEW.checklist_item_id))
BEGIN SELECT RAISE(ABORT, 'a Reading reference belongs to one task per Work node: two tasks of the same node never share it'); END;
CREATE TABLE worker_permission_request (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES project (id),
  session_id TEXT NOT NULL CHECK (length(session_id) BETWEEN 8 AND 80),
  permission TEXT NOT NULL CHECK (permission IN ('note', 'plan', 'execute', 'research', 'budget')),
  reason TEXT NOT NULL CHECK (length(reason) BETWEEN 15 AND 2000),
  requested_by TEXT NOT NULL,
  relay_id TEXT,
  outcome TEXT NOT NULL CHECK (outcome IN ('queued', 'refused')),
  detail TEXT NOT NULL DEFAULT '',
  requested_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX worker_permission_request_by_session ON worker_permission_request (project_id, session_id, permission);
CREATE INDEX plan_item_by_sheet ON plan_item (sheet_id);
CREATE TRIGGER sheet_default_plan AFTER INSERT ON sheet
BEGIN
  INSERT INTO plan_item (project_id, key, title, weight, ordinal, sheet_id, is_default)
  VALUES (NEW.project_id, 'sheet-default-' || NEW.id, NEW.title, 10, (SELECT COALESCE(MAX(ordinal), -1) + 1 FROM plan_item WHERE project_id = NEW.project_id), NEW.id, 1);
END;
CREATE TRIGGER sheet_default_plan_title AFTER UPDATE OF title ON sheet
BEGIN
  UPDATE plan_item SET title = NEW.title WHERE sheet_id = NEW.id AND is_default = 1 AND title = OLD.title;
END;
CREATE TRIGGER sheet_graph_joins_plan AFTER INSERT ON sheet_graph
BEGIN
  DELETE FROM plan_item_graph WHERE work_graph_id = NEW.work_graph_id AND plan_item_id IN (SELECT id FROM plan_item WHERE sheet_id IS NOT NEW.sheet_id);
  INSERT INTO plan_item_graph (plan_item_id, work_graph_id, project_id)
  SELECT d.id, NEW.work_graph_id, NEW.project_id FROM plan_item d WHERE d.sheet_id = NEW.sheet_id AND d.is_default = 1
    AND NOT EXISTS (SELECT 1 FROM plan_item_graph pg JOIN plan_item p ON p.id = pg.plan_item_id WHERE pg.work_graph_id = NEW.work_graph_id AND p.sheet_id = NEW.sheet_id);
END;
CREATE TRIGGER sheet_graph_leaves_plan AFTER DELETE ON sheet_graph
BEGIN
  DELETE FROM plan_item_graph WHERE work_graph_id = OLD.work_graph_id AND plan_item_id IN (SELECT id FROM plan_item WHERE sheet_id = OLD.sheet_id);
END;
CREATE UNIQUE INDEX sheet_graph_one_sheet ON sheet_graph (work_graph_id);
CREATE UNIQUE INDEX plan_item_one_default ON plan_item (sheet_id) WHERE is_default = 1;
CREATE TRIGGER plan_item_graph_same_sheet BEFORE INSERT ON plan_item_graph
WHEN (SELECT sheet_id FROM plan_item WHERE id = NEW.plan_item_id) IS NOT (SELECT sheet_id FROM sheet_graph WHERE work_graph_id = NEW.work_graph_id)
BEGIN SELECT RAISE(ABORT, 'a Plan item holds only graphs of its own sheet: use split_sheet_plan'); END;
CREATE TRIGGER plan_item_graph_same_sheet_update BEFORE UPDATE OF plan_item_id, work_graph_id ON plan_item_graph
WHEN (SELECT sheet_id FROM plan_item WHERE id = NEW.plan_item_id) IS NOT (SELECT sheet_id FROM sheet_graph WHERE work_graph_id = NEW.work_graph_id)
BEGIN SELECT RAISE(ABORT, 'a Plan item holds only graphs of its own sheet: use split_sheet_plan'); END;
CREATE TRIGGER plan_item_graph_one_per_sheet BEFORE INSERT ON plan_item_graph
WHEN EXISTS (SELECT 1 FROM plan_item_graph pg JOIN plan_item q ON q.id = pg.plan_item_id JOIN plan_item p ON p.id = NEW.plan_item_id
  WHERE pg.work_graph_id = NEW.work_graph_id AND p.sheet_id IS NOT NULL AND q.sheet_id = p.sheet_id AND q.id <> p.id)
BEGIN SELECT RAISE(ABORT, 'a graph is in one Plan item of its sheet'); END;
CREATE TRIGGER plan_item_graph_one_per_sheet_update BEFORE UPDATE OF plan_item_id, work_graph_id ON plan_item_graph
WHEN EXISTS (SELECT 1 FROM plan_item_graph pg JOIN plan_item q ON q.id = pg.plan_item_id JOIN plan_item p ON p.id = NEW.plan_item_id
  WHERE pg.work_graph_id = NEW.work_graph_id AND p.sheet_id IS NOT NULL AND q.sheet_id = p.sheet_id AND q.id <> p.id
    AND NOT (pg.plan_item_id = OLD.plan_item_id AND pg.work_graph_id = OLD.work_graph_id))
BEGIN SELECT RAISE(ABORT, 'a graph is in one Plan item of its sheet'); END;
CREATE TRIGGER plan_item_sheet_fixed BEFORE UPDATE OF sheet_id ON plan_item
WHEN OLD.sheet_id IS NOT NEW.sheet_id AND EXISTS (SELECT 1 FROM plan_item_graph WHERE plan_item_id = OLD.id)
BEGIN SELECT RAISE(ABORT, 'a Plan item with graphs cannot move to another sheet'); END;
CREATE TRIGGER plan_item_default_needs_sheet BEFORE INSERT ON plan_item
WHEN NEW.is_default = 1 AND NEW.sheet_id IS NULL
BEGIN SELECT RAISE(ABORT, 'a default Plan item belongs to a sheet'); END;
CREATE TRIGGER plan_item_default_stays BEFORE UPDATE OF is_default, sheet_id ON plan_item
WHEN OLD.is_default = 1 AND (NEW.is_default = 0 OR NEW.sheet_id IS NOT OLD.sheet_id) AND (SELECT "on" FROM purge_mode) = 0
BEGIN SELECT RAISE(ABORT, 'the default Plan item of a sheet stays its default'); END;
CREATE TRIGGER plan_item_default_not_made_by_update BEFORE UPDATE OF is_default ON plan_item
WHEN OLD.is_default = 0 AND NEW.is_default = 1
BEGIN SELECT RAISE(ABORT, 'a Plan item cannot be turned into the default'); END;
CREATE TRIGGER plan_item_default_not_deleted BEFORE DELETE ON plan_item
WHEN OLD.is_default = 1 AND (SELECT "on" FROM purge_mode) = 0 AND EXISTS (SELECT 1 FROM sheet WHERE id = OLD.sheet_id)
BEGIN SELECT RAISE(ABORT, 'the default Plan item of a sheet is removed only with its sheet'); END;
CREATE VIEW v_build_progress AS
SELECT project_id,
  CASE WHEN SUM(weight) = 0 THEN 0.0 ELSE ROUND(SUM(weight * percent) * 1.0 / SUM(weight), 1) END AS percent,
  COUNT(*) AS plan_items
FROM v_plan_progress
WHERE node_count > 0
GROUP BY project_id;
CREATE VIEW v_build_progress_soon AS
SELECT project_id, CASE WHEN SUM(weight) = 0 THEN 0.0 ELSE ROUND(SUM(weight * percent) * 1.0 / SUM(weight), 1) END AS percent
FROM v_plan_progress_soon WHERE node_count > 0 GROUP BY project_id;
CREATE TABLE edge_gate_split (
  gate_id INTEGER NOT NULL REFERENCES edge_gate (id) ON DELETE CASCADE,
  diff TEXT NOT NULL CHECK (length(trim(diff)) > 0),
  split TEXT NOT NULL CHECK (length(trim(split)) > 0),
  PRIMARY KEY (gate_id, diff, split)
);
INSERT INTO "purge_mode" ("id", "on") VALUES (1, 0);
INSERT INTO "action_trace_transition" ("from_state", "to_state") VALUES ('confusing', 'clear');
INSERT INTO "action_trace_transition" ("from_state", "to_state") VALUES ('confusing', 'doing');
INSERT INTO "action_trace_transition" ("from_state", "to_state") VALUES ('clear', 'pursuit');
INSERT INTO "action_trace_transition" ("from_state", "to_state") VALUES ('doing', 'confusing');
INSERT INTO "action_trace_transition" ("from_state", "to_state") VALUES ('doing', 'clear');
INSERT INTO "action_trace_transition" ("from_state", "to_state") VALUES ('clear', 'doing');
INSERT INTO "action_trace_transition" ("from_state", "to_state") VALUES ('pursuit', 'doing');
INSERT INTO "action_trace_transition" ("from_state", "to_state") VALUES ('confusing', 'done');
INSERT INTO "action_trace_transition" ("from_state", "to_state") VALUES ('clear', 'done');
INSERT INTO "action_trace_transition" ("from_state", "to_state") VALUES ('doing', 'done');
INSERT INTO "action_trace_transition" ("from_state", "to_state") VALUES ('pursuit', 'done');
INSERT INTO "action_trace_transition" ("from_state", "to_state") VALUES ('confusing', 'discarded');
INSERT INTO "action_trace_transition" ("from_state", "to_state") VALUES ('clear', 'discarded');
INSERT INTO "action_trace_transition" ("from_state", "to_state") VALUES ('doing', 'discarded');
INSERT INTO "action_trace_transition" ("from_state", "to_state") VALUES ('pursuit', 'discarded');
INSERT INTO "human_reference_intent" ("label") VALUES ('Problem');
INSERT INTO "human_reference_intent" ("label") VALUES ('Compare');
INSERT INTO "human_reference_intent" ("label") VALUES ('Evidence');
INSERT INTO "human_reference_intent" ("label") VALUES ('Explain');
INSERT INTO "human_reference_intent" ("label") VALUES ('Follow up');
