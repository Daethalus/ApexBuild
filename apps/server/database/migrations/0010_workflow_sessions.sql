-- A workflow node ends with its session's work, not with its first run: found by the session.
CREATE INDEX `workflow_run_nodes_session_idx` ON `workflow_run_nodes` (`session_id`);
