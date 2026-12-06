-- Migrate runner.async_timeout -> runner.timeout (preserve any customized value before pruning).
INSERT INTO "config" ("key", "value", "value_type", "prev_value", "description", "updated_by")
SELECT
  'runner.timeout',
  "value",
  'number',
  "prev_value",
  'Programmatic run timeout in seconds for both sync (delegate_to_agent) and async (delegate_async / schedule) runs (default 30 min)',
  "updated_by"
FROM "config"
WHERE "key" = 'runner.async_timeout'
ON CONFLICT ("key") DO NOTHING;
--> statement-breakpoint
-- Bump untouched agent.approval_timeout from old 300s default to 1800s (30 min).
UPDATE "config"
SET
  "value" = '1800',
  "description" = 'Tool approval wait timeout in seconds (default 30 min; treat-as-rejected on expiry)',
  "updated_at" = CURRENT_TIMESTAMP
WHERE "key" = 'agent.approval_timeout'
  AND "value" = '300'
  AND "updated_by" IS NULL;
--> statement-breakpoint
-- Prune all obsolete config keys; keep only the current predefined CONFIG_DEFAULTS
-- and guardrail.* toggles (managed exclusively in /admin/guardrails).
DELETE FROM "config"
WHERE "key" NOT LIKE 'guardrail.%'
  AND "key" NOT IN (
    -- sandbox (7)
    'sandbox.mode',
    'sandbox.timeout',
    'sandbox.stdout_max_chars',
    'sandbox.stderr_max_chars',
    'sandbox.wasm.pyodide_version',
    'sandbox.wasm.max_rss_mb',
    'sandbox.wasm.packages',
    -- datasource (5)
    'datasource.extract.timeout',
    'datasource.extract.max_rows',
    'datasource.extract.ttl_hours',
    'datasource.preview.max_rows',
    'datasource.preview.max_bytes',
    -- ssh (3)
    'ssh.exec_timeout',
    'ssh.max_output_bytes',
    'ssh.sftp_max_bytes',
    -- skill (3)
    'skill.max_file_bytes',
    'skill.max_files',
    'skill.max_total_bytes',
    -- kb (3)
    'kb.page_max_bytes',
    'kb.max_pages',
    'kb.max_folders',
    -- host (7)
    'host.file.root',
    'host.file.extra_roots',
    'host.shell.enabled',
    'host.shell.timeout',
    'host.shell.default_shell',
    'host.shell.allow_any_cwd',
    'host.shell.env_passthrough',
    -- download (4)
    'download.max_bytes',
    'download.allowed_extensions',
    'download.timeout',
    'download.allow_private_network',
    -- mcp (5)
    'mcp.discovery_timeout',
    'mcp.execution_timeout',
    'mcp.crop_image_for_llm',
    'mcp.version_negotiation',
    'mcp.task_poll_history_limit',
    -- runner (1)
    'runner.timeout',
    -- agent (1)
    'agent.approval_timeout',
    -- verification / test snapshots (2)
    'verification.payload_max_kb',
    'mcp.test_snapshot_max_kb',
    -- web search (2)
    'web_search.timeout',
    'web_search.searxng.language',
    -- generative ui (1)
    'generative_ui.enabled_components',
    -- chat attachments (2)
    'chat.attachment.image_max_bytes',
    'chat.attachment.text_max_bytes'
  );
