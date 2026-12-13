CREATE TABLE IF NOT EXISTS tenants (id uuid PRIMARY KEY, name text NOT NULL);
-- Owned VOD analytics. Collection keys are public write-only identifiers, not API tokens.
CREATE TABLE IF NOT EXISTS data_collection_keys (
 id uuid PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 collection_key text NOT NULL UNIQUE, name text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), revoked_at timestamptz
);
CREATE INDEX IF NOT EXISTS data_collection_keys_active ON data_collection_keys(tenant_id,created_at,id) WHERE revoked_at IS NULL;
CREATE TABLE IF NOT EXISTS data_views (
 id uuid PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 sdk_view_id text NOT NULL, projection jsonb NOT NULL DEFAULT '{}', event_count integer NOT NULL DEFAULT 0 CHECK(event_count BETWEEN 0 AND 10000),
 first_event_at timestamptz NOT NULL, last_event_at timestamptz NOT NULL, last_received_at timestamptz NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), finalized_at timestamptz, correction_deadline_at timestamptz,
 UNIQUE(tenant_id,sdk_view_id), UNIQUE(id,tenant_id)
);
CREATE INDEX IF NOT EXISTS data_views_history ON data_views(tenant_id,last_event_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS data_views_quiet ON data_views(last_received_at,id) WHERE finalized_at IS NULL;
CREATE INDEX IF NOT EXISTS data_views_retention ON data_views(created_at,id);
ALTER TABLE data_views ADD COLUMN IF NOT EXISTS engagement jsonb NOT NULL DEFAULT '{}';
ALTER TABLE data_views ADD COLUMN IF NOT EXISTS range_bytes integer NOT NULL DEFAULT 0 CHECK(range_bytes BETWEEN 0 AND 8388608);
CREATE INDEX IF NOT EXISTS data_views_engagement_missing ON data_views(created_at,id) WHERE engagement->>'version' IS DISTINCT FROM '1';
CREATE TABLE IF NOT EXISTS data_events (
 view_id uuid NOT NULL, tenant_id uuid NOT NULL, sequence integer NOT NULL CHECK(sequence BETWEEN 1 AND 10000),
 payload jsonb NOT NULL, payload_hash text NOT NULL,
 client_time bigint NOT NULL, transmitted_at bigint NOT NULL,
 occurred_at timestamptz NOT NULL, received_at timestamptz NOT NULL,
 PRIMARY KEY(view_id,sequence), FOREIGN KEY(view_id,tenant_id) REFERENCES data_views(id,tenant_id) ON DELETE CASCADE
);
ALTER TABLE data_views ADD COLUMN IF NOT EXISTS subviews jsonb NOT NULL DEFAULT '{}';
CREATE INDEX IF NOT EXISTS data_views_subviews_missing ON data_views(created_at,id) WHERE subviews->>'version' IS DISTINCT FROM '1';
ALTER TABLE data_events ADD COLUMN IF NOT EXISTS selected_schema_version integer NOT NULL DEFAULT 1 CHECK(selected_schema_version BETWEEN 1 AND 3);
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='data_events'::regclass AND conname='data_events_selected_schema_version_check' AND pg_get_constraintdef(oid) NOT LIKE '%<= 3%') THEN
  ALTER TABLE data_events DROP CONSTRAINT data_events_selected_schema_version_check;
  ALTER TABLE data_events ADD CONSTRAINT data_events_selected_schema_version_check CHECK(selected_schema_version BETWEEN 1 AND 3);
 END IF;
END $$;
ALTER TABLE data_events ADD COLUMN IF NOT EXISTS monitor jsonb;
CREATE INDEX IF NOT EXISTS data_events_monitor_missing ON data_events(view_id) WHERE monitor IS NULL;
CREATE INDEX IF NOT EXISTS data_events_monitor_v2_missing ON data_events(view_id) WHERE monitor IS NULL OR monitor->>'version' IS DISTINCT FROM '2';
-- The leading boolean is searchable even when JSON-expression selectivity is
-- unknown. ANALYZE also records its distribution after bulk history changes.
CREATE INDEX IF NOT EXISTS data_events_monitor_repair_lookup ON data_events((monitor IS NULL OR monitor->>'version' IS DISTINCT FROM '2'),view_id);
CREATE INDEX IF NOT EXISTS data_events_monitor_time ON data_events(tenant_id,occurred_at,view_id,sequence);
CREATE TABLE IF NOT EXISTS data_subviews (
 view_id uuid NOT NULL, tenant_id uuid NOT NULL,
 subview_type text NOT NULL CHECK(subview_type IN ('rendition','playback_mode')),
 from_sequence integer NOT NULL CHECK(from_sequence BETWEEN 1 AND 10000),
 to_sequence integer NOT NULL CHECK(to_sequence BETWEEN 2 AND 10000 AND to_sequence>from_sequence),
 start_ms double precision NOT NULL CHECK(start_ms>=0 AND start_ms<=9007199254740991),
 end_ms double precision NOT NULL CHECK(end_ms>start_ms AND end_ms<=9007199254740991),
 playing_ms double precision NOT NULL CHECK(playing_ms>0 AND playing_ms<=86400000),
 attrs jsonb NOT NULL CHECK(jsonb_typeof(attrs)='object' AND octet_length(attrs::text)<=8192),
 attribution text NOT NULL CHECK(attribution IN ('observed','sequence_gap','missing_boundary_counter','unsignalled_change','missing_metadata')),
 PRIMARY KEY(view_id,subview_type,to_sequence),
 FOREIGN KEY(view_id,tenant_id) REFERENCES data_views(id,tenant_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS data_subviews_query ON data_subviews(tenant_id,subview_type,start_ms,view_id,to_sequence);
CREATE TABLE IF NOT EXISTS data_ingest_budgets (
 tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE, day date NOT NULL,
 events integer NOT NULL CHECK(events>=0), PRIMARY KEY(tenant_id,day)
);
CREATE INDEX IF NOT EXISTS data_ingest_budgets_retention ON data_ingest_budgets(day,tenant_id);
-- Durable daily CSV generation. Immutable attempts survive tenant/day deletion for object cleanup.
CREATE TABLE IF NOT EXISTS data_view_exports (
 id uuid PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 export_date date NOT NULL, requested_generation bigint NOT NULL DEFAULT 1 CHECK(requested_generation>0),
 completed_generation bigint NOT NULL DEFAULT 0 CHECK(completed_generation>=0 AND completed_generation<=requested_generation),
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','preparing','ready','errored')),
 published_file_id uuid, processing_token uuid, processing_generation bigint, processing_started_at timestamptz,
 queued_generation bigint, dispatched_at timestamptz, attempts integer NOT NULL DEFAULT 0 CHECK(attempts>=0),
 next_attempt_at timestamptz NOT NULL DEFAULT now(), error_code text,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(tenant_id,export_date)
);
CREATE INDEX IF NOT EXISTS data_view_exports_pending ON data_view_exports(next_attempt_at,id) WHERE completed_generation<requested_generation;
CREATE INDEX IF NOT EXISTS data_view_exports_published_file ON data_view_exports(published_file_id) WHERE published_file_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS data_view_exports_processing_file ON data_view_exports(processing_token) WHERE processing_token IS NOT NULL;
CREATE TABLE IF NOT EXISTS data_view_export_files (
 id uuid PRIMARY KEY, tenant_id uuid NOT NULL, export_id uuid REFERENCES data_view_exports(id) ON DELETE SET NULL,
 export_date date NOT NULL, generation bigint NOT NULL, schema_id text NOT NULL,
 status text NOT NULL CHECK(status IN ('writing','published','obsolete')),
 object_key text NOT NULL UNIQUE, row_count integer, uncompressed_bytes bigint, compressed_bytes bigint, sha256 text,
 snapshot_at timestamptz, generated_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(),
 expires_at timestamptz NOT NULL DEFAULT now()+interval '7 days', retire_at timestamptz,
 next_cleanup_at timestamptz NOT NULL DEFAULT now()+interval '7 days',
 purge_after timestamptz NOT NULL DEFAULT now()+interval '8 days',
 CHECK(row_count IS NULL OR row_count>=0),
 CHECK(status<>'published' OR (row_count IS NOT NULL AND sha256 IS NOT NULL AND snapshot_at IS NOT NULL AND generated_at IS NOT NULL AND compressed_bytes IS NOT NULL AND uncompressed_bytes IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS data_view_export_files_cleanup ON data_view_export_files(next_cleanup_at,id);
CREATE INDEX IF NOT EXISTS data_view_export_files_tenant ON data_view_export_files(tenant_id,export_date,expires_at);
-- Old export attempts remain unknown; age alone cannot certify a suspended PUT.
ALTER TABLE data_view_export_files ADD COLUMN IF NOT EXISTS writer_finished_at timestamptz;
ALTER TABLE data_view_export_files ADD COLUMN IF NOT EXISTS cleaned_at timestamptz;
CREATE INDEX IF NOT EXISTS data_view_export_files_retention ON data_view_export_files(cleaned_at,id)
 WHERE status='obsolete' AND writer_finished_at IS NOT NULL AND cleaned_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS data_view_export_files_pending_cleanup ON data_view_export_files(next_cleanup_at,id)
 WHERE writer_finished_at IS NULL OR cleaned_at IS NULL;
CREATE TABLE IF NOT EXISTS playback_restrictions (
 id text PRIMARY KEY,tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 referrer jsonb NOT NULL,user_agent jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS playback_restrictions_tenant ON playback_restrictions(tenant_id,created_at DESC,id DESC);
CREATE TABLE IF NOT EXISTS api_keys (key_hash text PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id));
CREATE TABLE IF NOT EXISTS assets (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id), playback_id uuid NOT NULL UNIQUE,
  title text NOT NULL, filename text NOT NULL, status text NOT NULL CHECK(status IN ('uploading','processing','ready','errored','deleting','deleted')),
  generation integer NOT NULL DEFAULT 1, source_key text NOT NULL, source_size bigint NOT NULL,
  output_prefix text, output_files jsonb NOT NULL DEFAULT '[]', variants jsonb NOT NULL DEFAULT '[]',
  duration double precision, error_code text, created_at timestamptz NOT NULL DEFAULT now(),
  processing_token uuid, processing_started_at timestamptz
);
ALTER TABLE assets ADD COLUMN IF NOT EXISTS source_asset_id uuid;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS clip_spec jsonb;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS source_url text;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS source_ingested_at timestamptz;
CREATE INDEX IF NOT EXISTS assets_clip_source_pending ON assets(source_asset_id) WHERE source_ingested_at IS NULL AND status='processing';
CREATE TABLE IF NOT EXISTS asset_clip_requests (
 tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 idempotency_key uuid NOT NULL, request_hash text NOT NULL,
 asset_id uuid NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
 created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(tenant_id,idempotency_key)
);
CREATE TABLE IF NOT EXISTS uploads (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id), asset_id uuid NOT NULL REFERENCES assets(id),
  idempotency_key text NOT NULL, request_hash text NOT NULL, s3_id text, object_key text NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'creating', size_bytes bigint NOT NULL,
  expires_at timestamptz NOT NULL DEFAULT now() + interval '24 hours',
  UNIQUE(tenant_id,idempotency_key)
);
CREATE TABLE IF NOT EXISTS asset_events (
  id bigserial PRIMARY KEY, asset_id uuid NOT NULL REFERENCES assets(id), generation integer NOT NULL,
  type text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS job_outbox (
  id bigserial PRIMARY KEY, kind text NOT NULL CHECK(kind IN ('encode','cleanup')), asset_id uuid NOT NULL REFERENCES assets(id),
  generation integer NOT NULL, sent_at timestamptz, UNIQUE(kind,asset_id,generation)
);
CREATE INDEX IF NOT EXISTS assets_tenant_created ON assets(tenant_id,created_at DESC,id DESC);

CREATE TABLE IF NOT EXISTS video_delivery_receipts (
 id uuid PRIMARY KEY,
 tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 asset_id uuid NOT NULL, generation integer NOT NULL CHECK(generation>0),
 kind text NOT NULL CHECK(kind IN ('segment','init','manifest','download','master','image','text')),
 asset_snapshot jsonb NOT NULL,
 expected_bytes bigint NOT NULL CHECK(expected_bytes>=0 AND expected_bytes<=9007199254740991),
 observed_bytes bigint CHECK(observed_bytes>=0 AND observed_bytes<=9007199254740991),
 confirmed_bytes bigint CHECK(confirmed_bytes>=0 AND confirmed_bytes<=9007199254740991),
 media_duration_ms integer CHECK(media_duration_ms>=0 AND media_duration_ms<=7200000),
 resolution_tier text CHECK(resolution_tier IN ('audio-only','720p','1080p','1440p','2160p')),
 outcome text NOT NULL DEFAULT 'pending' CHECK(outcome IN ('pending','complete','incomplete')),
 reason text CHECK(reason IN ('client_close','source_error','length_mismatch','response_status')),
 started_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz,
 CHECK (
   (outcome='pending' AND observed_bytes IS NULL AND confirmed_bytes IS NULL AND reason IS NULL AND finished_at IS NULL)
   OR (outcome='complete' AND observed_bytes IS NOT NULL AND confirmed_bytes IS NOT NULL AND observed_bytes=expected_bytes AND confirmed_bytes=observed_bytes AND reason IS NULL AND finished_at IS NOT NULL)
   OR (outcome='incomplete' AND observed_bytes IS NOT NULL AND confirmed_bytes IS NULL AND reason IS NOT NULL AND finished_at IS NOT NULL)
 )
);
CREATE INDEX IF NOT EXISTS video_delivery_receipts_environment ON video_delivery_receipts(tenant_id,started_at,id);
CREATE INDEX IF NOT EXISTS video_delivery_receipts_asset ON video_delivery_receipts(tenant_id,asset_id,started_at,id);
CREATE INDEX IF NOT EXISTS video_delivery_receipts_pending ON video_delivery_receipts(started_at,id) WHERE outcome='pending';
CREATE INDEX IF NOT EXISTS video_delivery_receipts_retention ON video_delivery_receipts(started_at,id);

-- Verified primary input acceptance is independent of the current asset lifecycle.
CREATE TABLE IF NOT EXISTS video_ingest_receipts (
 asset_id uuid PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 generation integer NOT NULL CHECK(generation>0), kind text NOT NULL CHECK(kind IN ('upload','url_import')),
 title text NOT NULL, accepted_at timestamptz NOT NULL, accepted_bytes bigint NOT NULL CHECK(accepted_bytes>=0),
 duration_ms bigint CHECK(duration_ms>0), duration_measured_at timestamptz,
 CHECK((duration_ms IS NULL)=(duration_measured_at IS NULL))
);
CREATE INDEX IF NOT EXISTS video_ingest_receipts_environment ON video_ingest_receipts(tenant_id,accepted_at,asset_id);
CREATE INDEX IF NOT EXISTS video_ingest_receipts_retention ON video_ingest_receipts(accepted_at,asset_id);

CREATE TABLE IF NOT EXISTS track_ingest_receipts (
 track_id uuid PRIMARY KEY, asset_id uuid NOT NULL, tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 generation integer NOT NULL CHECK(generation>0), track_type text NOT NULL CHECK(track_type IN ('audio','text')),
 kind text NOT NULL CHECK(kind IN ('upload','url_import')), title text NOT NULL,
 accepted_at timestamptz NOT NULL, accepted_bytes bigint NOT NULL CHECK(accepted_bytes>=0),
 duration_ms bigint CHECK(duration_ms>0), duration_measured_at timestamptz,
 CHECK((duration_ms IS NULL)=(duration_measured_at IS NULL)), CHECK(track_type='audio' OR duration_ms IS NULL)
);
CREATE INDEX IF NOT EXISTS track_ingest_receipts_environment ON track_ingest_receipts(tenant_id,accepted_at,asset_id,track_id);
CREATE INDEX IF NOT EXISTS track_ingest_receipts_asset ON track_ingest_receipts(tenant_id,asset_id,accepted_at,track_id);
CREATE INDEX IF NOT EXISTS track_ingest_receipts_retention ON track_ingest_receipts(accepted_at,track_id);

CREATE TABLE IF NOT EXISTS video_delivery_catalog (
 asset_id uuid NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
 tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 generation integer NOT NULL CHECK(generation>0), object_key text NOT NULL CHECK(octet_length(object_key)<=2048),
 media_duration_ms integer NOT NULL CHECK(media_duration_ms>0 AND media_duration_ms<=7200000),
 resolution_tier text CHECK(resolution_tier IN ('audio-only','720p','1080p','1440p','2160p')),
 PRIMARY KEY(asset_id,generation,object_key)
);

CREATE TABLE IF NOT EXISTS video_storage_usage (
 asset_id uuid PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 generation integer NOT NULL CHECK(generation>0), title text NOT NULL,
 status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','scanning','complete','partial','error')),
 bytes numeric(30,0) CHECK(bytes>=0), object_count integer CHECK(object_count>=0), measured_generation integer,
 measured_started_at timestamptz, measured_finished_at timestamptz,
 attempt_finished_at timestamptz, error_code text,
 processing_token uuid, processing_started_at timestamptz, queued_at timestamptz,
 next_scan_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE video_storage_usage ADD COLUMN IF NOT EXISTS is_internal_clip boolean;
UPDATE video_storage_usage v SET is_internal_clip=(a.source_asset_id IS NOT NULL OR a.clip_spec IS NOT NULL) FROM assets a WHERE a.id=v.asset_id AND a.tenant_id=v.tenant_id AND v.is_internal_clip IS NULL;
CREATE INDEX IF NOT EXISTS video_storage_usage_due ON video_storage_usage(next_scan_at,asset_id);
CREATE INDEX IF NOT EXISTS video_storage_usage_tenant ON video_storage_usage(tenant_id,asset_id);
CREATE OR REPLACE FUNCTION track_video_storage_usage() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN
  UPDATE video_storage_usage SET status='error',error_code='asset_removed',processing_token=NULL,is_internal_clip=(OLD.source_asset_id IS NOT NULL OR OLD.clip_spec IS NOT NULL),
   processing_started_at=NULL,queued_at=NULL,next_scan_at='infinity' WHERE asset_id=OLD.id;
  RETURN OLD;
 END IF;
 INSERT INTO video_storage_usage(asset_id,tenant_id,generation,title,is_internal_clip) VALUES(NEW.id,NEW.tenant_id,NEW.generation,NEW.title,(NEW.source_asset_id IS NOT NULL OR NEW.clip_spec IS NOT NULL))
 ON CONFLICT(asset_id) DO UPDATE SET title=EXCLUDED.title,generation=EXCLUDED.generation,is_internal_clip=EXCLUDED.is_internal_clip,
  status=CASE WHEN video_storage_usage.generation<>EXCLUDED.generation THEN 'pending' ELSE video_storage_usage.status END,
  processing_token=CASE WHEN video_storage_usage.generation<>EXCLUDED.generation THEN NULL ELSE video_storage_usage.processing_token END,
  processing_started_at=CASE WHEN video_storage_usage.generation<>EXCLUDED.generation THEN NULL ELSE video_storage_usage.processing_started_at END,
  queued_at=CASE WHEN video_storage_usage.generation<>EXCLUDED.generation THEN NULL ELSE video_storage_usage.queued_at END,
  next_scan_at=CASE WHEN video_storage_usage.generation<>EXCLUDED.generation THEN now() ELSE video_storage_usage.next_scan_at END;
 RETURN NEW;
END $$;
DO $$ BEGIN
 IF NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgname='assets_storage_usage' AND tgrelid='assets'::regclass) THEN
  CREATE TRIGGER assets_storage_usage AFTER INSERT OR UPDATE OF generation,title OR DELETE ON assets
   FOR EACH ROW EXECUTE FUNCTION track_video_storage_usage();
  INSERT INTO video_storage_usage(asset_id,tenant_id,generation,title)
   SELECT id,tenant_id,generation,title FROM assets ON CONFLICT(asset_id) DO NOTHING;
 END IF;
END $$;
ALTER TABLE uploads ADD COLUMN IF NOT EXISTS checked_at timestamptz NOT NULL DEFAULT '-infinity';

-- Compatibility resources are additive; legacy tenants become environments on bootstrap.
CREATE TABLE IF NOT EXISTS organizations (id uuid PRIMARY KEY, name text NOT NULL);
CREATE TABLE IF NOT EXISTS environments (
  id uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  organization_id uuid NOT NULL REFERENCES organizations(id), name text NOT NULL
);
CREATE TABLE IF NOT EXISTS access_tokens (
  id text PRIMARY KEY, secret_hash text NOT NULL, tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  scopes text[] NOT NULL, revoked_at timestamptz, created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE assets ADD COLUMN IF NOT EXISTS mux_managed boolean NOT NULL DEFAULT false;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS compat_settings jsonb NOT NULL DEFAULT '{}';
ALTER TABLE assets ADD COLUMN IF NOT EXISTS test_expires_at timestamptz;
CREATE INDEX IF NOT EXISTS assets_test_expiration ON assets(test_expires_at,id) WHERE test_expires_at IS NOT NULL AND status NOT IN ('deleting','deleted');
CREATE OR REPLACE FUNCTION assign_test_expiration() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.compat_settings->'test'='true'::jsonb AND NEW.test_expires_at IS NULL THEN
  NEW.test_expires_at:=NEW.created_at+interval '24 hours';
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS assets_test_expiration ON assets;
CREATE TRIGGER assets_test_expiration BEFORE INSERT ON assets FOR EACH ROW EXECUTE FUNCTION assign_test_expiration();
CREATE TABLE IF NOT EXISTS playback_ids (
  id text PRIMARY KEY, asset_id uuid NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  policy text NOT NULL CHECK(policy IN ('public','signed')), created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS signing_keys (
  id text PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  public_key text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS direct_uploads (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  reserved_asset_id uuid NOT NULL UNIQUE, asset_id uuid REFERENCES assets(id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'waiting' CHECK(status IN ('waiting','asset_created','cancelled','timed_out','errored')),
  token_hash text NOT NULL, cors_origin text NOT NULL, settings jsonb NOT NULL, timeout integer NOT NULL,
  received bigint NOT NULL DEFAULT 0, total bigint, expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), cleaned_at timestamptz
);
CREATE TABLE IF NOT EXISTS upload_chunks (
  upload_id uuid NOT NULL REFERENCES direct_uploads(id) ON DELETE CASCADE,
  start_byte bigint NOT NULL, size_bytes integer NOT NULL, digest text NOT NULL, object_key text NOT NULL,
  PRIMARY KEY(upload_id,start_byte)
);
CREATE TABLE IF NOT EXISTS webhook_endpoints (
  id text PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  address text NOT NULL, signing_secret text NOT NULL, enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(tenant_id,address)
);
CREATE TABLE IF NOT EXISTS webhook_events (
  id uuid PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  type text NOT NULL, payload jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id bigserial PRIMARY KEY, event_id uuid NOT NULL REFERENCES webhook_events(id) ON DELETE CASCADE,
  endpoint_id text NOT NULL REFERENCES webhook_endpoints(id) ON DELETE CASCADE,
  attempts integer NOT NULL DEFAULT 0, next_attempt_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz, last_status integer, last_error text,
  UNIQUE(event_id,endpoint_id)
);
CREATE INDEX IF NOT EXISTS webhook_deliveries_pending ON webhook_deliveries(next_attempt_at) WHERE delivered_at IS NULL;
ALTER TABLE webhook_deliveries ADD COLUMN IF NOT EXISTS attempt_token uuid;
CREATE TABLE IF NOT EXISTS webhook_attempts (
  id bigserial PRIMARY KEY, delivery_id bigint NOT NULL REFERENCES webhook_deliveries(id) ON DELETE CASCADE,
  status integer, error text, created_at timestamptz NOT NULL DEFAULT now()
);

-- Owned Data alerting. No rule/channel mutation contract is published by Mux.
CREATE TABLE IF NOT EXISTS data_annotations (
 id uuid PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 date timestamptz NOT NULL, note text NOT NULL, sub_property_id text,
 version integer NOT NULL DEFAULT 1 CHECK(version>0), creation_request_id uuid, creation_hash text,
 deleted_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS data_annotations_requests ON data_annotations(tenant_id,creation_request_id);
CREATE INDEX IF NOT EXISTS data_annotations_timeline ON data_annotations(tenant_id,date DESC,id DESC) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS data_alert_rules (
 id uuid PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 version integer NOT NULL DEFAULT 1 CHECK(version>0), configuration jsonb NOT NULL,
 enabled boolean NOT NULL DEFAULT true, state jsonb NOT NULL, last_evaluation jsonb,
 evaluation_error text, next_eval_at timestamptz NOT NULL DEFAULT now(),
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), deleted_at timestamptz,
 UNIQUE(id,tenant_id)
);
CREATE INDEX IF NOT EXISTS data_alert_rules_due ON data_alert_rules(next_eval_at,id) WHERE enabled AND deleted_at IS NULL;
ALTER TABLE data_alert_rules ADD COLUMN IF NOT EXISTS creation_hash text;
ALTER TABLE data_alert_rules ADD COLUMN IF NOT EXISTS creation_request_id uuid;
CREATE UNIQUE INDEX IF NOT EXISTS data_alert_creation_requests ON data_alert_rules(tenant_id,creation_request_id);
CREATE INDEX IF NOT EXISTS data_alert_rules_tenant ON data_alert_rules(tenant_id,created_at,id) WHERE deleted_at IS NULL;
CREATE TABLE IF NOT EXISTS data_incidents (
 id uuid PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 rule_id uuid NOT NULL, rule_version integer NOT NULL, kind text NOT NULL CHECK(kind IN ('threshold','anomaly')),
 status text NOT NULL CHECK(status IN ('open','closed','expired')), severity text NOT NULL CHECK(severity IN ('warning','alert')),
 configuration jsonb NOT NULL, measurement text NOT NULL, threshold double precision NOT NULL,
 started_at timestamptz NOT NULL, detected_at timestamptz NOT NULL, resolved_at timestamptz, closed_at timestamptz,
 value_on_open double precision NOT NULL, current_value double precision, value_on_close double precision, peak_value double precision NOT NULL,
 sample jsonb NOT NULL, resolution_reason text, created_at timestamptz NOT NULL DEFAULT now(),
 CHECK((status='open' AND resolved_at IS NULL AND closed_at IS NULL) OR (status<>'open' AND resolved_at IS NOT NULL AND closed_at IS NOT NULL)),
 UNIQUE(id,tenant_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS data_incidents_active ON data_incidents(tenant_id,rule_id) WHERE status='open';
CREATE INDEX IF NOT EXISTS data_incidents_tenant ON data_incidents(tenant_id,started_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS data_incidents_rule_history ON data_incidents(tenant_id,rule_id,started_at DESC,id DESC);
CREATE TABLE IF NOT EXISTS data_incident_transitions (
 id uuid PRIMARY KEY, incident_id uuid NOT NULL, tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 kind text NOT NULL CHECK(kind IN ('opened','closed','expired')),
 event_id uuid NOT NULL UNIQUE REFERENCES webhook_events(id) ON DELETE CASCADE,
 occurred_at timestamptz NOT NULL, queued_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(incident_id,tenant_id) REFERENCES data_incidents(id,tenant_id) ON DELETE CASCADE,
 UNIQUE(incident_id,kind)
);
CREATE TABLE IF NOT EXISTS data_incident_notifications (
 id bigserial PRIMARY KEY, transition_id uuid NOT NULL REFERENCES data_incident_transitions(id) ON DELETE CASCADE,
 endpoint_id text NOT NULL, delivery_id bigint REFERENCES webhook_deliveries(id) ON DELETE SET NULL,
 queued_at timestamptz NOT NULL DEFAULT now(), UNIQUE(transition_id,endpoint_id)
);
-- Direct provider channels are owned extensions, separate from signed webhooks.
CREATE TABLE IF NOT EXISTS data_notification_channels (
 id uuid PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 name text NOT NULL, type text NOT NULL CHECK(type IN ('email','slack','pagerduty')),
 kind text NOT NULL CHECK(kind IN ('all','threshold','anomaly')), enabled boolean NOT NULL DEFAULT true,
 version integer NOT NULL DEFAULT 1 CHECK(version>0), destination_ciphertext text NOT NULL,
 creation_request_id uuid NOT NULL, creation_hash text NOT NULL, deleted_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(tenant_id,creation_request_id), UNIQUE(id,tenant_id)
);
CREATE INDEX IF NOT EXISTS data_notification_channels_tenant ON data_notification_channels(tenant_id) WHERE deleted_at IS NULL;
CREATE TABLE IF NOT EXISTS data_incident_channel_subscriptions (
 id uuid PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 incident_id uuid NOT NULL, channel_id uuid NOT NULL, channel_version integer NOT NULL,
 name text NOT NULL, type text NOT NULL CHECK(type IN ('email','slack','pagerduty')),
 destination_ciphertext text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(incident_id,tenant_id) REFERENCES data_incidents(id,tenant_id) ON DELETE CASCADE,
 FOREIGN KEY(channel_id,tenant_id) REFERENCES data_notification_channels(id,tenant_id),
 UNIQUE(incident_id,channel_id)
);
CREATE TABLE IF NOT EXISTS data_channel_deliveries (
 id bigserial PRIMARY KEY, subscription_id uuid NOT NULL REFERENCES data_incident_channel_subscriptions(id) ON DELETE CASCADE,
 transition_id uuid NOT NULL REFERENCES data_incident_transitions(id) ON DELETE CASCADE,
 attempts integer NOT NULL DEFAULT 0, next_attempt_at timestamptz NOT NULL DEFAULT now(),
 lease_id uuid, lease_until timestamptz, last_attempt_at timestamptz,
 delivered_at timestamptz, cancelled_at timestamptz, last_status integer, last_error text,
 created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(subscription_id,transition_id)
);
CREATE INDEX IF NOT EXISTS data_channel_deliveries_due ON data_channel_deliveries(next_attempt_at,id) WHERE delivered_at IS NULL AND cancelled_at IS NULL;
ALTER TABLE data_incidents ADD COLUMN IF NOT EXISTS evidence jsonb NOT NULL DEFAULT '{}';
ALTER TABLE data_incidents ADD COLUMN IF NOT EXISTS observed_views bigint NOT NULL DEFAULT 0 CHECK(observed_views>=0);
ALTER TABLE data_incidents ADD COLUMN IF NOT EXISTS observed_views_on_open bigint NOT NULL DEFAULT 0 CHECK(observed_views_on_open>=0);
ALTER TABLE data_incidents ADD COLUMN IF NOT EXISTS known_failed_views bigint CHECK(known_failed_views>=0);
CREATE TABLE IF NOT EXISTS data_alert_pending_views (
 rule_id uuid NOT NULL, tenant_id uuid NOT NULL, view_id uuid NOT NULL,
 PRIMARY KEY(rule_id,view_id), FOREIGN KEY(rule_id,tenant_id) REFERENCES data_alert_rules(id,tenant_id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS data_incident_views (
 incident_id uuid NOT NULL, tenant_id uuid NOT NULL, view_id uuid NOT NULL,
 PRIMARY KEY(incident_id,view_id), FOREIGN KEY(incident_id,tenant_id) REFERENCES data_incidents(id,tenant_id) ON DELETE CASCADE
);
ALTER TABLE data_incident_notifications ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0;
ALTER TABLE data_incident_notifications ADD COLUMN IF NOT EXISTS last_attempt_at timestamptz;
ALTER TABLE data_incident_notifications ADD COLUMN IF NOT EXISTS delivered_at timestamptz;
ALTER TABLE data_incident_notifications ADD COLUMN IF NOT EXISTS last_status integer;
ALTER TABLE data_incident_notifications ADD COLUMN IF NOT EXISTS last_error text;
CREATE INDEX IF NOT EXISTS data_incident_notifications_delivery ON data_incident_notifications(delivery_id) WHERE delivery_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS data_anomaly_settings (
 tenant_id uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
 enabled boolean NOT NULL DEFAULT false, version integer NOT NULL DEFAULT 1 CHECK(version>0),
 webhook_endpoint_ids text[] NOT NULL DEFAULT '{}',
 next_eval_at timestamptz NOT NULL DEFAULT now(), activated_at timestamptz NOT NULL DEFAULT now(),
 evaluated_at timestamptz, evaluation_error text, has_more boolean NOT NULL DEFAULT false,
 title_capacity_exceeded boolean NOT NULL DEFAULT false, consumed_views bigint NOT NULL DEFAULT 0,
 skipped_title_views bigint NOT NULL DEFAULT 0, updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS data_anomaly_settings_due ON data_anomaly_settings(next_eval_at,tenant_id) WHERE enabled;
ALTER TABLE data_anomaly_settings ADD COLUMN IF NOT EXISTS unknown_outcomes_pending boolean NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS data_anomaly_views (
 ordinal bigserial PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 view_id uuid NOT NULL, failed boolean NOT NULL, title text, skipped_title boolean NOT NULL DEFAULT false,
 consumed_at timestamptz NOT NULL DEFAULT now(), UNIQUE(tenant_id,view_id)
);
CREATE INDEX IF NOT EXISTS data_anomaly_views_baseline ON data_anomaly_views(tenant_id,ordinal DESC);
CREATE INDEX IF NOT EXISTS data_anomaly_views_retention ON data_anomaly_views(consumed_at,ordinal);
CREATE INDEX IF NOT EXISTS data_views_anomaly_source ON data_views(tenant_id,finalized_at,id) WHERE finalized_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS data_anomaly_streams (
 id uuid PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 scope text NOT NULL CHECK(scope IN ('environment','title')), title text NOT NULL DEFAULT '',
 active boolean NOT NULL DEFAULT true, state jsonb NOT NULL,
 last_member_at timestamptz, last_bucket_at timestamptz, last_bucket jsonb,
 completed_buckets bigint NOT NULL DEFAULT 0, created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(tenant_id,scope,title), CHECK(scope<>'environment' OR title='')
);
CREATE INDEX IF NOT EXISTS data_anomaly_streams_active ON data_anomaly_streams(tenant_id,last_member_at,id) WHERE active;

CREATE TABLE IF NOT EXISTS static_renditions (
  id uuid PRIMARY KEY, asset_id uuid NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  resolution text NOT NULL CHECK(resolution IN ('highest','audio-only','2160p','1440p','1080p','720p','540p','480p','360p','270p')),
  name text NOT NULL, passthrough text, status text NOT NULL DEFAULT 'preparing'
    CHECK(status IN ('preparing','ready','skipped','errored','deleting','deleted')),
  generation integer NOT NULL DEFAULT 1, processing_token uuid, processing_started_at timestamptz,
  output_prefix text, width integer, height integer, bitrate integer, filesize bigint, resolution_tier text,
  error_code text, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS static_rendition_resolution ON static_renditions(asset_id,resolution)
  WHERE status NOT IN ('deleting','deleted');
CREATE TABLE IF NOT EXISTS rendition_outbox (
  id bigserial PRIMARY KEY, rendition_id uuid NOT NULL REFERENCES static_renditions(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK(kind IN ('static-render','static-cleanup')), generation integer NOT NULL,
  sent_at timestamptz, UNIQUE(rendition_id,kind,generation)
);
CREATE TABLE IF NOT EXISTS static_attempts (
  token uuid PRIMARY KEY, rendition_id uuid NOT NULL REFERENCES static_renditions(id) ON DELETE CASCADE,
  output_prefix text NOT NULL UNIQUE, next_cleanup_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE OR REPLACE FUNCTION compatible_static_data(rendition_uuid uuid) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT jsonb_strip_nulls(jsonb_build_object(
    'id',r.id,'resolution',r.resolution,'name',r.name,
    'ext',CASE WHEN r.resolution='audio-only' THEN 'm4a' ELSE 'mp4' END,
    'type',CASE WHEN r.resolution IN ('highest','audio-only') THEN 'standard' ELSE 'advanced' END,
    'status',CASE WHEN r.status IN ('deleting','deleted') THEN NULL ELSE r.status END,
    'passthrough',r.passthrough,'width',r.width,'height',r.height,'bitrate',r.bitrate,
    'filesize',r.filesize::text,'resolution_tier',r.resolution_tier
  )) FROM static_renditions r WHERE r.id=rendition_uuid
$$;

ALTER TABLE assets ADD COLUMN IF NOT EXISTS media_tracks jsonb NOT NULL DEFAULT '[]';
CREATE TABLE IF NOT EXISTS text_tracks (
  id uuid PRIMARY KEY, asset_id uuid NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  text_type text NOT NULL CHECK(text_type IN ('subtitles','chapters')), language_code text NOT NULL,
  name text NOT NULL, closed_captions boolean, passthrough text,
  status text NOT NULL DEFAULT 'preparing' CHECK(status IN ('preparing','ready','errored','deleting','deleted')),
  generation integer NOT NULL DEFAULT 1, source_url text, output_prefix text, error_code text,
  processing_token uuid, processing_started_at timestamptz, created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE text_tracks ADD COLUMN IF NOT EXISTS source_text text;
ALTER TABLE text_tracks ADD COLUMN IF NOT EXISTS track_type text NOT NULL DEFAULT 'text' CHECK(track_type IN ('text','audio'));
ALTER TABLE text_tracks ALTER COLUMN text_type DROP NOT NULL;
ALTER TABLE text_tracks ADD COLUMN IF NOT EXISTS audio_channels integer;
ALTER TABLE text_tracks ADD COLUMN IF NOT EXISTS duration double precision;
ALTER TABLE text_tracks ADD COLUMN IF NOT EXISTS output_files jsonb NOT NULL DEFAULT '[]';
ALTER TABLE text_tracks ADD COLUMN IF NOT EXISTS source_key text;
ALTER TABLE text_tracks ADD COLUMN IF NOT EXISTS clip_start_time double precision NOT NULL DEFAULT 0;
ALTER TABLE text_tracks ADD COLUMN IF NOT EXISTS source_track_id uuid REFERENCES text_tracks(id) ON DELETE SET NULL;
ALTER TABLE text_tracks ADD COLUMN IF NOT EXISTS source_ingested_at timestamptz;
ALTER TABLE text_tracks ADD COLUMN IF NOT EXISTS source_size bigint CHECK(source_size>=0);
ALTER TABLE text_tracks ADD COLUMN IF NOT EXISTS source_kind text CHECK(source_kind IN ('upload','url_import'));
ALTER TABLE text_tracks ADD COLUMN IF NOT EXISTS is_internal_source boolean;
UPDATE text_tracks SET is_internal_source=true WHERE is_internal_source IS NULL AND (source_track_id IS NOT NULL OR source_text IS NOT NULL);
CREATE INDEX IF NOT EXISTS track_source_refs ON text_tracks(source_track_id) WHERE source_track_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS text_track_requests (
  asset_id uuid NOT NULL REFERENCES assets(id) ON DELETE CASCADE, idempotency_key uuid NOT NULL,
  request_hash text NOT NULL, track_id uuid NOT NULL REFERENCES text_tracks(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(asset_id,idempotency_key)
);
DROP INDEX IF EXISTS text_track_names;
CREATE UNIQUE INDEX IF NOT EXISTS asset_track_names ON text_tracks(asset_id,track_type,name) WHERE status NOT IN ('deleting','deleted');
CREATE TABLE IF NOT EXISTS track_outbox (
  id bigserial PRIMARY KEY, track_id uuid NOT NULL REFERENCES text_tracks(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK(kind IN ('track-ingest','track-cleanup')), generation integer NOT NULL, sent_at timestamptz,
  UNIQUE(track_id,kind,generation)
);
CREATE TABLE IF NOT EXISTS track_attempts (
  token uuid PRIMARY KEY, track_id uuid NOT NULL REFERENCES text_tracks(id) ON DELETE CASCADE,
  output_prefix text NOT NULL UNIQUE, next_cleanup_at timestamptz NOT NULL DEFAULT now(), created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS track_attempts_cleanup ON track_attempts(next_cleanup_at);
CREATE OR REPLACE FUNCTION compatible_track_data(track_uuid uuid) RETURNS jsonb LANGUAGE sql STABLE AS $$
 SELECT jsonb_strip_nulls(jsonb_build_object('id',t.id,'type',t.track_type,'text_type',t.text_type,'text_source',CASE WHEN t.track_type='text' THEN 'uploaded' END,
   'language_code',t.language_code,'name',t.name,'closed_captions',t.closed_captions,'passthrough',t.passthrough,
   'primary',CASE WHEN t.track_type='audio' THEN false END,'max_channels',t.audio_channels,'duration',t.duration,
   'status',CASE WHEN t.status='deleting' THEN 'deleted' ELSE t.status END)) FROM text_tracks t WHERE t.id=track_uuid
$$;

CREATE TABLE IF NOT EXISTS master_exports (
 id uuid PRIMARY KEY, asset_id uuid NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
 asset_generation integer NOT NULL, generation integer NOT NULL DEFAULT 1,
 status text NOT NULL DEFAULT 'preparing' CHECK(status IN ('preparing','ready','errored','deleting','deleted')),
 output_prefix text, url text, expires_at timestamptz, error_code text,
 processing_token uuid, processing_started_at timestamptz, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS master_active_asset ON master_exports(asset_id) WHERE status NOT IN ('deleting','deleted');
CREATE TABLE IF NOT EXISTS master_outbox (
 id bigserial PRIMARY KEY, export_id uuid NOT NULL REFERENCES master_exports(id) ON DELETE CASCADE,
 kind text NOT NULL CHECK(kind IN ('master-render','master-cleanup')), generation integer NOT NULL,
 sent_at timestamptz, UNIQUE(export_id,kind,generation)
);
CREATE TABLE IF NOT EXISTS master_attempts (
 token uuid PRIMARY KEY, export_id uuid NOT NULL REFERENCES master_exports(id) ON DELETE CASCADE,
 output_prefix text NOT NULL, next_cleanup_at timestamptz NOT NULL DEFAULT now()+interval '10 minutes'
);
CREATE INDEX IF NOT EXISTS master_attempts_cleanup ON master_attempts(next_cleanup_at);
CREATE OR REPLACE FUNCTION compatible_master_data(asset_uuid uuid) RETURNS jsonb LANGUAGE sql STABLE AS $$
 SELECT COALESCE((SELECT jsonb_build_object('master_access','temporary','master',
  jsonb_strip_nulls(jsonb_build_object('status',m.status,'url',CASE WHEN m.status='ready' THEN m.url END)))
 FROM master_exports m JOIN assets a ON a.id=m.asset_id WHERE m.asset_id=asset_uuid
 AND a.status NOT IN ('deleting','deleted') AND a.generation=m.asset_generation
 AND m.status IN ('preparing','ready','errored') AND (m.expires_at IS NULL OR m.expires_at>now())
 LIMIT 1),jsonb_build_object('master_access','none'))
$$;

CREATE TABLE IF NOT EXISTS legacy_mp4_exports (
 asset_id uuid PRIMARY KEY REFERENCES assets(id) ON DELETE CASCADE,
 mode text NOT NULL CHECK(mode IN ('none','standard','capped-1080p','audio-only','audio-only,capped-1080p')),
 status text NOT NULL CHECK(status IN ('disabled','preparing','ready','errored')),
 generation integer NOT NULL DEFAULT 1, asset_generation integer NOT NULL,
 processing_token uuid, processing_started_at timestamptz, output_prefix text,
 files jsonb NOT NULL DEFAULT '[]', error_code text
);
CREATE TABLE IF NOT EXISTS legacy_mp4_outbox (
 id bigserial PRIMARY KEY,asset_id uuid NOT NULL REFERENCES legacy_mp4_exports(asset_id) ON DELETE CASCADE,
 kind text NOT NULL CHECK(kind IN ('legacy-mp4-render','legacy-mp4-cleanup')),generation integer NOT NULL,
 sent_at timestamptz,UNIQUE(asset_id,kind,generation)
);
CREATE TABLE IF NOT EXISTS legacy_mp4_attempts (
 token uuid PRIMARY KEY,asset_id uuid NOT NULL REFERENCES legacy_mp4_exports(asset_id) ON DELETE CASCADE,
 generation integer NOT NULL,output_prefix text NOT NULL UNIQUE,next_cleanup_at timestamptz NOT NULL DEFAULT now()
);
CREATE OR REPLACE FUNCTION compatible_legacy_mp4_data(asset_uuid uuid) RETURNS jsonb LANGUAGE sql STABLE AS $$
 SELECT COALESCE((SELECT jsonb_build_object('mp4_support',m.mode)||
 CASE WHEN m.mode='none' AND EXISTS(SELECT 1 FROM static_renditions r WHERE r.asset_id=m.asset_id AND r.status NOT IN ('deleting','deleted')) THEN '{}'::jsonb
 ELSE jsonb_build_object('static_renditions',jsonb_build_object('status',m.status)||CASE WHEN m.status='ready' THEN jsonb_build_object('files',m.files) ELSE '{}'::jsonb END) END
 FROM legacy_mp4_exports m WHERE m.asset_id=asset_uuid),'{}'::jsonb)
$$;
CREATE OR REPLACE FUNCTION compatible_asset_data(asset_uuid uuid) RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT jsonb_strip_nulls(jsonb_build_object(
    'id', a.id, 'created_at', floor(extract(epoch FROM a.created_at))::bigint::text,
    'status', CASE WHEN a.status='ready' THEN 'ready' WHEN a.status='errored' THEN 'errored' ELSE 'preparing' END,
    'test', COALESCE(a.compat_settings->'test','false'::jsonb),
    'normalize_audio', COALESCE(a.compat_settings->'normalize_audio','false'::jsonb),
    'max_resolution_tier', COALESCE(a.compat_settings->>'max_resolution_tier','1080p'),
    'resolution_tier', CASE WHEN a.status='ready' THEN (SELECT CASE WHEN max((v->>'width')::numeric*(v->>'height')::numeric)=0 THEN 'audio-only'
      WHEN max((v->>'width')::numeric*(v->>'height')::numeric)<=921600 THEN '720p'
      WHEN max((v->>'width')::numeric*(v->>'height')::numeric)<=2073600 THEN '1080p'
      WHEN max((v->>'width')::numeric*(v->>'height')::numeric)<=4194304 THEN '1440p'
      WHEN max((v->>'width')::numeric*(v->>'height')::numeric)<=8294400 THEN '2160p' END FROM jsonb_array_elements(a.variants) v) END,
    'max_stored_frame_rate', CASE WHEN a.status='ready' THEN (SELECT max((v->>'frameRate')::numeric) FROM jsonb_array_elements(a.variants) v) END,
    'tracks', a.media_tracks || COALESCE((SELECT jsonb_agg(compatible_track_data(t.id) ORDER BY t.created_at,t.id) FROM text_tracks t WHERE t.asset_id=a.id AND t.status NOT IN ('deleted','deleting')),'[]'::jsonb),
    'static_renditions', (SELECT jsonb_build_object('files',jsonb_agg(compatible_static_data(r.id) ORDER BY r.created_at,r.id)) FROM static_renditions r WHERE r.asset_id=a.id AND r.status NOT IN ('deleted','deleting') HAVING count(*)>0),
    'source_asset_id',a.source_asset_id, 'thumbnail_time',a.compat_settings->'thumbnail_time', 'duration', a.duration, 'passthrough', a.compat_settings->'passthrough', 'meta', a.compat_settings->'meta',
    'playback_ids', COALESCE((SELECT jsonb_agg(jsonb_build_object('id',p.id,'policy',p.policy) ORDER BY p.created_at,p.id) FROM playback_ids p WHERE p.asset_id=a.id),'[]'::jsonb),
    'errors', CASE WHEN a.status='errored' THEN jsonb_build_object('type','video','messages',CASE WHEN a.error_code IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(a.error_code) END) ELSE NULL END
  )) || compatible_master_data(a.id) || compatible_legacy_mp4_data(a.id) FROM assets a WHERE a.id=asset_uuid
$$;
CREATE OR REPLACE FUNCTION queue_compatible_event(env uuid, event_type text, resource_type text, resource_id text, event_data jsonb)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE event_id uuid := gen_random_uuid();
BEGIN
  INSERT INTO webhook_events(id,tenant_id,type,payload) VALUES(event_id,env,event_type,jsonb_build_object(
    'id',event_id,'type',event_type,'created_at',to_char(now() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'environment',jsonb_build_object('id',env,'name',(SELECT name FROM tenants WHERE id=env)),
    'object',jsonb_build_object('type',resource_type,'id',resource_id),'data',event_data));
  INSERT INTO webhook_deliveries(event_id,endpoint_id) SELECT event_id,id FROM webhook_endpoints WHERE tenant_id=env AND enabled;
  RETURN event_id;
END $$;
CREATE OR REPLACE FUNCTION asset_event_to_webhook() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE a assets; event_type text;
BEGIN
  SELECT * INTO a FROM assets WHERE id=NEW.asset_id;
  IF NOT a.mux_managed THEN RETURN NEW; END IF;
  event_type := CASE NEW.type WHEN 'ready' THEN 'video.asset.ready' WHEN 'errored' THEN 'video.asset.errored' WHEN 'deleted' THEN 'video.asset.deleted' ELSE NULL END;
  IF event_type IS NOT NULL THEN
    PERFORM queue_compatible_event(a.tenant_id,event_type,'asset',a.id::text,compatible_asset_data(a.id));
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER compatible_asset_event AFTER INSERT ON asset_events FOR EACH ROW EXECUTE FUNCTION asset_event_to_webhook();

CREATE TABLE IF NOT EXISTS dashboard_users (
  id uuid PRIMARY KEY, email text NOT NULL UNIQUE, name text NOT NULL,
  password_hash text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS memberships (
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES dashboard_users(id) ON DELETE CASCADE,
  role text NOT NULL CHECK(role IN ('admin','member','viewer')), PRIMARY KEY(organization_id,user_id)
);
CREATE TABLE IF NOT EXISTS dashboard_sessions (
  token_hash text PRIMARY KEY, user_id uuid NOT NULL REFERENCES dashboard_users(id) ON DELETE CASCADE,
  csrf_hash text NOT NULL, expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS login_attempts (
  key_hash text PRIMARY KEY, attempts integer NOT NULL, expires_at timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS invitations (
  id uuid PRIMARY KEY, organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  email text NOT NULL, role text NOT NULL CHECK(role IN ('admin','member','viewer')),
  token_hash text NOT NULL UNIQUE, expires_at timestamptz NOT NULL, accepted_at timestamptz,
  created_by uuid NOT NULL REFERENCES dashboard_users(id), created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE access_tokens ADD COLUMN IF NOT EXISTS name text NOT NULL DEFAULT 'API token';
ALTER TABLE environments ADD COLUMN IF NOT EXISTS type text NOT NULL DEFAULT 'production' CHECK(type IN ('production','development'));
ALTER TABLE assets ADD COLUMN IF NOT EXISTS input_info jsonb;

CREATE TABLE IF NOT EXISTS asset_import_requests (
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  idempotency_key uuid NOT NULL, request_hash text NOT NULL,
  asset_id uuid NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(tenant_id,idempotency_key)
);

-- The cache row is also durable job intent. Authorization is never cached here.
CREATE TABLE IF NOT EXISTS image_cache (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), asset_id uuid NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
 generation integer NOT NULL, cache_key text NOT NULL, options jsonb NOT NULL,
 status text NOT NULL DEFAULT 'preparing' CHECK(status IN ('preparing','ready','errored')),
 output_prefix text, metadata jsonb, error_code text, sent_at timestamptz,
 processing_token uuid, processing_started_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(asset_id,generation,cache_key)
);
CREATE INDEX IF NOT EXISTS image_pending ON image_cache(sent_at) WHERE status='preparing';
CREATE TABLE IF NOT EXISTS image_attempts (
 token uuid PRIMARY KEY, image_id uuid NOT NULL REFERENCES image_cache(id) ON DELETE CASCADE,
 output_prefix text NOT NULL, next_cleanup_at timestamptz NOT NULL DEFAULT now()
);

-- Asset-owned elementary HLS prepared lazily for alternate audio. Track removal
-- must not remove the primary presentation or interrupt other audio languages.
CREATE TABLE IF NOT EXISTS audio_presentations (
 asset_id uuid PRIMARY KEY REFERENCES assets(id) ON DELETE CASCADE,
 asset_generation integer NOT NULL,
 status text NOT NULL DEFAULT 'preparing' CHECK(status IN ('preparing','ready','deleted')),
 output_prefix text, output_files jsonb NOT NULL DEFAULT '[]',
 processing_token uuid, processing_started_at timestamptz
);
CREATE TABLE IF NOT EXISTS audio_presentation_attempts (
 token uuid PRIMARY KEY, asset_id uuid NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
 output_prefix text NOT NULL UNIQUE, next_cleanup_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS audio_presentation_cleanup ON audio_presentation_attempts(next_cleanup_at);

-- Native multipart sessions may attach audio to an existing ready asset.
ALTER TABLE uploads ADD COLUMN IF NOT EXISTS track_id uuid REFERENCES text_tracks(id) ON DELETE CASCADE;
ALTER TABLE uploads ADD COLUMN IF NOT EXISTS track_generation integer;
ALTER TABLE uploads ADD COLUMN IF NOT EXISTS filename text;
ALTER TABLE uploads ADD COLUMN IF NOT EXISTS fingerprint text;
CREATE INDEX IF NOT EXISTS uploads_track ON uploads(track_id) WHERE track_id IS NOT NULL;

-- Saved UI views are session-owned; API tokens cannot impersonate a panel user.
CREATE TABLE IF NOT EXISTS analytics_presets (
 id uuid PRIMARY KEY, environment_id uuid NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
 owner_id uuid NOT NULL REFERENCES dashboard_users(id) ON DELETE CASCADE,
 name text NOT NULL CHECK(length(name) BETWEEN 1 AND 80),
 visibility text NOT NULL CHECK(visibility IN ('personal','team')),
 config jsonb NOT NULL CHECK(jsonb_typeof(config)='object'), version integer NOT NULL DEFAULT 1 CHECK(version>0),
 creation_hash text NOT NULL, last_write_hash text, last_writer_id uuid REFERENCES dashboard_users(id) ON DELETE SET NULL,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS analytics_presets_scope ON analytics_presets(environment_id,visibility,owner_id);
CREATE TABLE IF NOT EXISTS analytics_preferences (
 user_id uuid NOT NULL REFERENCES dashboard_users(id) ON DELETE CASCADE,
 environment_id uuid NOT NULL REFERENCES environments(id) ON DELETE CASCADE,
 time_zone text NOT NULL DEFAULT 'local' CHECK(time_zone IN ('local','UTC')),
 active_preset_id uuid REFERENCES analytics_presets(id) ON DELETE SET NULL,
 version integer NOT NULL DEFAULT 1 CHECK(version>0), PRIMARY KEY(user_id,environment_id)
);

-- Recovery secrets are reconstructed from purpose-separated HMAC, never stored raw.
CREATE TABLE IF NOT EXISTS dashboard_password_resets (
 id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES dashboard_users(id) ON DELETE CASCADE,
 token_hash text NOT NULL UNIQUE, expires_at timestamptz NOT NULL,
 consumed_at timestamptz, sent_at timestamptz, failed_at timestamptz,
 attempts integer NOT NULL DEFAULT 0 CHECK(attempts>=0 AND attempts<=5),
 next_attempt_at timestamptz NOT NULL DEFAULT now(), lease_id uuid, lease_until timestamptz,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS dashboard_password_reset_user ON dashboard_password_resets(user_id);
CREATE INDEX IF NOT EXISTS dashboard_password_reset_pending ON dashboard_password_resets(next_attempt_at)
 WHERE sent_at IS NULL AND consumed_at IS NULL AND failed_at IS NULL;

-- Encrypted TOTP material; raw recovery codes and login challenges never persist.
CREATE TABLE IF NOT EXISTS dashboard_mfa (
 user_id uuid PRIMARY KEY REFERENCES dashboard_users(id) ON DELETE CASCADE,
 secret_ciphertext text NOT NULL, generation uuid NOT NULL,
 last_counter bigint, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS dashboard_mfa_recovery_codes (
 user_id uuid NOT NULL REFERENCES dashboard_mfa(user_id) ON DELETE CASCADE,
 code_hash text NOT NULL, used_at timestamptz, PRIMARY KEY(user_id,code_hash)
);
CREATE TABLE IF NOT EXISTS dashboard_mfa_enrollments (
 user_id uuid PRIMARY KEY REFERENCES dashboard_users(id) ON DELETE CASCADE,
 id uuid NOT NULL UNIQUE, secret_ciphertext text NOT NULL, credential_digest text NOT NULL,
 expires_at timestamptz NOT NULL, attempts integer NOT NULL DEFAULT 0 CHECK(attempts>=0 AND attempts<=5)
);
CREATE TABLE IF NOT EXISTS dashboard_mfa_challenges (
 token_hash text PRIMARY KEY, user_id uuid NOT NULL REFERENCES dashboard_users(id) ON DELETE CASCADE,
 credential_digest text NOT NULL, mfa_generation uuid NOT NULL,
 expires_at timestamptz NOT NULL, attempts integer NOT NULL DEFAULT 0 CHECK(attempts>=0 AND attempts<=5),
 consumed_at timestamptz, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS dashboard_mfa_challenge_user ON dashboard_mfa_challenges(user_id);

-- Environment admission quotas. All asset creation paths share these guards,
-- including URL imports, clips, native multipart and compatible direct uploads.
CREATE TABLE IF NOT EXISTS environment_quotas (
  tenant_id uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  max_assets integer CHECK(max_assets BETWEEN 0 AND 1000000000),
  max_active_ingests integer CHECK(max_active_ingests BETWEEN 0 AND 1000000),
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO environment_quotas(tenant_id) SELECT id FROM tenants ON CONFLICT DO NOTHING;
CREATE OR REPLACE FUNCTION initialize_environment_quota() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO environment_quotas(tenant_id) VALUES(NEW.id) ON CONFLICT DO NOTHING;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS tenants_initialize_quota ON tenants;
CREATE TRIGGER tenants_initialize_quota AFTER INSERT ON tenants FOR EACH ROW EXECUTE FUNCTION initialize_environment_quota();
CREATE INDEX IF NOT EXISTS assets_quota_usage ON assets(tenant_id,status) WHERE status<>'deleted';
CREATE INDEX IF NOT EXISTS direct_uploads_quota_usage ON direct_uploads(tenant_id,expires_at,reserved_asset_id) WHERE status='waiting';

CREATE OR REPLACE FUNCTION environment_quota_usage(env uuid, excluded_asset uuid DEFAULT NULL)
RETURNS TABLE(retained_assets bigint, active_ingests bigint) LANGUAGE sql STABLE AS $$
  WITH videos AS (
    SELECT count(*) AS retained,count(*) FILTER(WHERE status IN ('uploading','processing')) AS active
    FROM assets WHERE tenant_id=env AND status<>'deleted' AND id IS DISTINCT FROM excluded_asset
  ), reservations AS (
    SELECT count(*) AS pending FROM direct_uploads u
    WHERE u.tenant_id=env AND u.status='waiting' AND u.expires_at>statement_timestamp()
      AND u.reserved_asset_id IS DISTINCT FROM excluded_asset
      AND NOT EXISTS(SELECT 1 FROM assets a WHERE a.id=u.reserved_asset_id)
  ) SELECT videos.retained+reservations.pending,videos.active+reservations.pending FROM videos,reservations
$$;

CREATE OR REPLACE FUNCTION check_environment_admission(env uuid, asset uuid, retained boolean, active boolean)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE quota environment_quotas; usage record;
BEGIN
  -- The row exists before any asset admission. Waiting creators see the previous
  -- transaction's committed admission before they count, across API instances.
  SELECT * INTO STRICT quota FROM environment_quotas WHERE tenant_id=env FOR UPDATE;
  IF (NOT retained OR quota.max_assets IS NULL) AND (NOT active OR quota.max_active_ingests IS NULL) THEN RETURN; END IF;
  SELECT * INTO usage FROM environment_quota_usage(env,asset);
  IF retained AND quota.max_assets IS NOT NULL AND usage.retained_assets>=quota.max_assets THEN
    RAISE EXCEPTION USING ERRCODE='P7501',MESSAGE='Environment video limit reached. Delete a video or ask an administrator to raise the limit.';
  END IF;
  IF active AND quota.max_active_ingests IS NOT NULL AND usage.active_ingests>=quota.max_active_ingests THEN
    RAISE EXCEPTION USING ERRCODE='P7502',MESSAGE='Environment ingest limit reached. Wait for an upload or import to finish, or ask an administrator to raise the limit.';
  END IF;
END $$;
CREATE OR REPLACE FUNCTION guard_asset_admission() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE retained boolean; active boolean;
BEGIN
  IF TG_OP='INSERT' THEN
    -- Lock before examining expiry: a waiting conversion can cross its deadline.
    PERFORM 1 FROM environment_quotas WHERE tenant_id=NEW.tenant_id FOR UPDATE;
    -- A live direct upload already owns both admissions. Completion must still
    -- work after an administrator lowers limits below current usage.
    IF EXISTS(SELECT 1 FROM direct_uploads WHERE tenant_id=NEW.tenant_id
      AND reserved_asset_id=NEW.id AND status='waiting' AND expires_at>clock_timestamp()) THEN
      -- Keep this place locked through commit even if the reservation expires
      -- while the asset remains invisible to concurrent admission checks.
      RETURN NEW;
    END IF;
    retained := NEW.status<>'deleted'; active := NEW.status IN ('uploading','processing');
  ELSE
    retained := OLD.status='deleted' AND NEW.status<>'deleted';
    active := OLD.status NOT IN ('uploading','processing') AND NEW.status IN ('uploading','processing');
  END IF;
  IF retained OR active THEN PERFORM check_environment_admission(NEW.tenant_id,NEW.id,retained,active); END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS assets_environment_admission ON assets;
CREATE TRIGGER assets_environment_admission BEFORE INSERT OR UPDATE OF status ON assets FOR EACH ROW EXECUTE FUNCTION guard_asset_admission();
CREATE OR REPLACE FUNCTION guard_direct_upload_admission() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status='waiting' AND NEW.expires_at>statement_timestamp() THEN
    IF TG_OP='INSERT' THEN
      PERFORM check_environment_admission(NEW.tenant_id,NEW.reserved_asset_id,true,true);
    ELSIF OLD.status<>'waiting' OR OLD.expires_at<=statement_timestamp() THEN
      PERFORM check_environment_admission(NEW.tenant_id,NEW.reserved_asset_id,true,true);
    END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS direct_uploads_environment_admission ON direct_uploads;
CREATE TRIGGER direct_uploads_environment_admission BEFORE INSERT OR UPDATE OF status,expires_at ON direct_uploads FOR EACH ROW EXECUTE FUNCTION guard_direct_upload_admission();

-- Bounded ordinary webhook-history retention; incident audit is excluded.
CREATE INDEX IF NOT EXISTS webhook_attempts_retention ON webhook_attempts(created_at,id);
CREATE INDEX IF NOT EXISTS webhook_attempts_delivery ON webhook_attempts(delivery_id,id);
CREATE INDEX IF NOT EXISTS webhook_deliveries_delivered_retention ON webhook_deliveries(delivered_at,id) WHERE delivered_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS webhook_deliveries_exhausted_retention ON webhook_deliveries(next_attempt_at,id) WHERE delivered_at IS NULL AND attempts>=12;
CREATE INDEX IF NOT EXISTS webhook_events_retention ON webhook_events(created_at,id);
CREATE INDEX IF NOT EXISTS data_incident_notifications_delivery ON data_incident_notifications(delivery_id) WHERE delivery_id IS NOT NULL;

-- Primary-source admission budget. Derived objects and temporary storage are not
-- physical disk quotas. Unknown sources reserve up to the existing 5-GiB limit.
ALTER TABLE environment_quotas ADD COLUMN IF NOT EXISTS max_source_bytes bigint
  CHECK(max_source_bytes BETWEEN 0 AND 9007199254740991);
ALTER TABLE assets ADD COLUMN IF NOT EXISTS source_reserved_bytes bigint CHECK(source_reserved_bytes>=0);
ALTER TABLE direct_uploads ADD COLUMN IF NOT EXISTS source_reserved_bytes bigint CHECK(source_reserved_bytes>=0);
UPDATE assets SET source_reserved_bytes=CASE
  WHEN status='deleted' THEN 0
  WHEN source_size>0 THEN source_size
  WHEN status IN ('uploading','processing','deleting') THEN 5368709120
  ELSE 0 END WHERE source_reserved_bytes IS NULL;
UPDATE direct_uploads SET source_reserved_bytes=CASE
  WHEN status='waiting' AND expires_at>statement_timestamp()
    AND NOT EXISTS(SELECT 1 FROM assets a WHERE a.id=reserved_asset_id)
  THEN GREATEST(COALESCE(total,5368709120),received)
  ELSE 0 END WHERE source_reserved_bytes IS NULL;
ALTER TABLE assets ALTER COLUMN source_reserved_bytes SET NOT NULL;
ALTER TABLE direct_uploads ALTER COLUMN source_reserved_bytes SET NOT NULL;

CREATE OR REPLACE FUNCTION environment_source_byte_usage(env uuid, excluded_asset uuid DEFAULT NULL)
RETURNS numeric LANGUAGE sql STABLE AS $$
  SELECT COALESCE((SELECT sum(source_reserved_bytes) FROM assets
    WHERE tenant_id=env AND status<>'deleted' AND id IS DISTINCT FROM excluded_asset),0)
  + COALESCE((SELECT sum(source_reserved_bytes) FROM direct_uploads u
    WHERE u.tenant_id=env AND u.status='waiting' AND u.expires_at>statement_timestamp()
      AND u.reserved_asset_id IS DISTINCT FROM excluded_asset
      AND NOT EXISTS(SELECT 1 FROM assets a WHERE a.id=u.reserved_asset_id)),0)
$$;
CREATE OR REPLACE FUNCTION guard_asset_source_budget() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE maximum bigint; used numeric; prior bigint:=0; desired bigint;
BEGIN
  IF TG_OP='INSERT' THEN
    SELECT source_reserved_bytes INTO prior FROM direct_uploads
      WHERE tenant_id=NEW.tenant_id AND reserved_asset_id=NEW.id
        AND status='waiting' AND expires_at>clock_timestamp();
    prior:=COALESCE(prior,0);
  ELSIF OLD.status<>'deleted' AND OLD.tenant_id=NEW.tenant_id THEN prior:=OLD.source_reserved_bytes;
  END IF;
  IF NEW.status='deleted' THEN desired:=0;
  ELSIF NEW.source_size>0 THEN
    desired:=NEW.source_size;
    IF TG_OP='UPDATE' THEN
      -- A repeated reservation or claim refresh is not an authoritative size
      -- update. Preserve growth credit until source_size changes or work ends.
      IF NEW.source_size=OLD.source_size AND NEW.status IN ('uploading','processing','deleting') THEN
        desired:=GREATEST(desired,NEW.source_reserved_bytes);
      END IF;
    END IF;
  ELSIF NEW.status IN ('uploading','processing','deleting') THEN
    IF TG_OP='INSERT' THEN
      IF prior>0 THEN desired:=prior; END IF;
    ELSIF OLD.status IN ('uploading','processing','deleting') AND OLD.tenant_id=NEW.tenant_id THEN
      desired:=NEW.source_reserved_bytes;
    END IF;
  ELSE desired:=0;
  END IF;
  -- Shrink/finish within an existing reservation without serializing unrelated
  -- transfers. Only new allocation or growth takes the environment quota lock.
  IF desired IS NOT NULL AND desired<=prior THEN
    NEW.source_reserved_bytes:=desired; RETURN NEW;
  END IF;
  SELECT max_source_bytes INTO STRICT maximum FROM environment_quotas WHERE tenant_id=NEW.tenant_id FOR UPDATE;
  IF maximum IS NOT NULL THEN SELECT environment_source_byte_usage(NEW.tenant_id,NEW.id) INTO used; END IF;
  IF desired IS NULL THEN
    desired:=CASE WHEN maximum IS NULL THEN 5368709120 ELSE LEAST(5368709120,GREATEST(0,maximum-used)) END;
    IF desired<1 THEN
      RAISE EXCEPTION USING ERRCODE='P7503',MESSAGE='Environment source byte limit reached. Delete a video or ask an administrator to raise the source budget.';
    END IF;
  END IF;
  IF maximum IS NOT NULL AND used+desired>maximum THEN
    RAISE EXCEPTION USING ERRCODE='P7503',MESSAGE='Environment source byte limit reached. Delete a video or ask an administrator to raise the source budget.';
  END IF;
  NEW.source_reserved_bytes:=desired; RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS assets_environment_source_bytes ON assets;
CREATE TRIGGER assets_environment_source_bytes BEFORE INSERT OR UPDATE OF status,source_size,source_reserved_bytes,tenant_id ON assets
  FOR EACH ROW EXECUTE FUNCTION guard_asset_source_budget();

CREATE OR REPLACE FUNCTION guard_direct_source_budget() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE maximum bigint; used numeric; prior bigint:=0; desired bigint;
BEGIN
  IF NEW.status<>'waiting' OR NEW.expires_at<=clock_timestamp()
    OR EXISTS(SELECT 1 FROM assets WHERE id=NEW.reserved_asset_id) THEN
    NEW.source_reserved_bytes:=0; RETURN NEW;
  END IF;
  IF TG_OP='UPDATE' THEN
    IF OLD.status='waiting' AND OLD.expires_at>clock_timestamp()
      AND OLD.tenant_id=NEW.tenant_id AND OLD.reserved_asset_id=NEW.reserved_asset_id THEN prior:=OLD.source_reserved_bytes;
    END IF;
  END IF;
  IF NEW.total IS NOT NULL THEN desired:=GREATEST(NEW.total,NEW.received);
  ELSIF prior>0 THEN desired:=GREATEST(NEW.source_reserved_bytes,NEW.received);
  END IF;
  IF desired IS NOT NULL AND desired>0 AND desired<=prior THEN
    NEW.source_reserved_bytes:=desired; RETURN NEW;
  END IF;
  SELECT max_source_bytes INTO STRICT maximum FROM environment_quotas WHERE tenant_id=NEW.tenant_id FOR UPDATE;
  IF maximum IS NOT NULL THEN SELECT environment_source_byte_usage(NEW.tenant_id,NEW.reserved_asset_id) INTO used; END IF;
  IF desired IS NULL THEN
    desired:=CASE WHEN maximum IS NULL THEN 5368709120 ELSE LEAST(5368709120,GREATEST(0,maximum-used)) END;
  END IF;
  IF desired<1 OR (maximum IS NOT NULL AND used+desired>maximum) THEN
    RAISE EXCEPTION USING ERRCODE='P7503',MESSAGE='Environment source byte limit reached. Delete a video or ask an administrator to raise the source budget.';
  END IF;
  NEW.source_reserved_bytes:=desired; RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS direct_uploads_environment_source_bytes ON direct_uploads;
CREATE TRIGGER direct_uploads_environment_source_bytes BEFORE INSERT OR UPDATE OF status,expires_at,total,received,source_reserved_bytes,tenant_id,reserved_asset_id ON direct_uploads
  FOR EACH ROW EXECUTE FUNCTION guard_direct_source_budget();

-- Internal media history: retain live recovery signals and cleanup tombstones.
ALTER TABLE legacy_mp4_outbox ADD COLUMN IF NOT EXISTS completed_at timestamptz;
CREATE INDEX IF NOT EXISTS asset_events_retention ON asset_events(created_at,id);
CREATE INDEX IF NOT EXISTS job_outbox_retention ON job_outbox(sent_at,id) WHERE sent_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS rendition_outbox_retention ON rendition_outbox(sent_at,id) WHERE sent_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS track_outbox_retention ON track_outbox(sent_at,id) WHERE sent_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS master_outbox_retention ON master_outbox(sent_at,id) WHERE sent_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS legacy_mp4_outbox_retention ON legacy_mp4_outbox(sent_at,id) WHERE sent_at IS NOT NULL;
ALTER TABLE direct_uploads ADD COLUMN IF NOT EXISTS digests_pruned_at timestamptz;
CREATE INDEX IF NOT EXISTS direct_uploads_history_retention ON direct_uploads(cleaned_at,id)
 WHERE cleaned_at IS NOT NULL AND digests_pruned_at IS NULL AND status IN ('asset_created','cancelled','timed_out','errored');

-- Only acknowledged writers can retire their cleanup intent after a later sweep.
-- Historical/abandoned writes keep null markers; migration invents no completion.
ALTER TABLE legacy_mp4_attempts ADD COLUMN IF NOT EXISTS writer_finished_at timestamptz;
ALTER TABLE legacy_mp4_attempts ADD COLUMN IF NOT EXISTS cleaned_at timestamptz;
CREATE INDEX IF NOT EXISTS legacy_mp4_attempts_retention ON legacy_mp4_attempts(cleaned_at,token)
 WHERE writer_finished_at IS NOT NULL AND cleaned_at IS NOT NULL;
ALTER TABLE track_attempts ADD COLUMN IF NOT EXISTS generation integer;
ALTER TABLE track_attempts ADD COLUMN IF NOT EXISTS writer_finished_at timestamptz;
ALTER TABLE track_attempts ADD COLUMN IF NOT EXISTS cleaned_at timestamptz;
CREATE INDEX IF NOT EXISTS track_attempts_retention ON track_attempts(cleaned_at,token)
 WHERE generation IS NOT NULL AND writer_finished_at IS NOT NULL AND cleaned_at IS NOT NULL;
ALTER TABLE audio_presentation_attempts ADD COLUMN IF NOT EXISTS asset_generation integer;
ALTER TABLE audio_presentation_attempts ADD COLUMN IF NOT EXISTS writer_finished_at timestamptz;
ALTER TABLE audio_presentation_attempts ADD COLUMN IF NOT EXISTS cleaned_at timestamptz;
CREATE INDEX IF NOT EXISTS audio_presentation_attempts_retention ON audio_presentation_attempts(cleaned_at,token)
 WHERE asset_generation IS NOT NULL AND writer_finished_at IS NOT NULL AND cleaned_at IS NOT NULL;
ALTER TABLE static_attempts ADD COLUMN IF NOT EXISTS generation integer;
ALTER TABLE static_attempts ADD COLUMN IF NOT EXISTS writer_finished_at timestamptz;
ALTER TABLE static_attempts ADD COLUMN IF NOT EXISTS cleaned_at timestamptz;
CREATE INDEX IF NOT EXISTS static_attempts_retention ON static_attempts(cleaned_at,token)
 WHERE generation IS NOT NULL AND writer_finished_at IS NOT NULL AND cleaned_at IS NOT NULL;
ALTER TABLE master_attempts ADD COLUMN IF NOT EXISTS generation integer;
ALTER TABLE master_attempts ADD COLUMN IF NOT EXISTS writer_finished_at timestamptz;
ALTER TABLE master_attempts ADD COLUMN IF NOT EXISTS cleaned_at timestamptz;
CREATE INDEX IF NOT EXISTS master_attempts_retention ON master_attempts(cleaned_at,token)
 WHERE generation IS NOT NULL AND writer_finished_at IS NOT NULL AND cleaned_at IS NOT NULL;
ALTER TABLE image_attempts ADD COLUMN IF NOT EXISTS generation integer;
ALTER TABLE image_attempts ADD COLUMN IF NOT EXISTS writer_finished_at timestamptz;
ALTER TABLE image_attempts ADD COLUMN IF NOT EXISTS cleaned_at timestamptz;
CREATE INDEX IF NOT EXISTS image_attempts_retention ON image_attempts(cleaned_at,token)
 WHERE generation IS NOT NULL AND writer_finished_at IS NOT NULL AND cleaned_at IS NOT NULL;

-- Broker rows are transient; outboxes retain cleanup intent and submission IDs.
ALTER TABLE job_outbox ADD COLUMN IF NOT EXISTS queue_job_id uuid;
ALTER TABLE job_outbox ADD COLUMN IF NOT EXISTS cleanup_checked_at timestamptz;
ALTER TABLE rendition_outbox ADD COLUMN IF NOT EXISTS queue_job_id uuid;
ALTER TABLE rendition_outbox ADD COLUMN IF NOT EXISTS cleanup_checked_at timestamptz;
ALTER TABLE track_outbox ADD COLUMN IF NOT EXISTS queue_job_id uuid;
ALTER TABLE track_outbox ADD COLUMN IF NOT EXISTS cleanup_checked_at timestamptz;
ALTER TABLE master_outbox ADD COLUMN IF NOT EXISTS queue_job_id uuid;
ALTER TABLE master_outbox ADD COLUMN IF NOT EXISTS cleanup_checked_at timestamptz;
ALTER TABLE legacy_mp4_outbox ADD COLUMN IF NOT EXISTS queue_job_id uuid;
ALTER TABLE legacy_mp4_outbox ADD COLUMN IF NOT EXISTS cleanup_checked_at timestamptz;
CREATE INDEX IF NOT EXISTS job_outbox_cleanup_recovery ON job_outbox(cleanup_checked_at NULLS FIRST,id) WHERE kind='cleanup' AND sent_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS rendition_outbox_cleanup_recovery ON rendition_outbox(cleanup_checked_at NULLS FIRST,id) WHERE kind='static-cleanup' AND sent_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS track_outbox_cleanup_recovery ON track_outbox(cleanup_checked_at NULLS FIRST,id) WHERE kind='track-cleanup' AND sent_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS master_outbox_cleanup_recovery ON master_outbox(cleanup_checked_at NULLS FIRST,id) WHERE kind='master-cleanup' AND sent_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS legacy_mp4_outbox_cleanup_recovery ON legacy_mp4_outbox(cleanup_checked_at NULLS FIRST,id) WHERE kind='legacy-mp4-cleanup' AND sent_at IS NOT NULL;

-- Confirmed cleanup receipts retain history without consuming recurring sweeps.
CREATE INDEX IF NOT EXISTS legacy_mp4_attempts_pending_cleanup ON legacy_mp4_attempts(next_cleanup_at)
 WHERE writer_finished_at IS NULL OR cleaned_at IS NULL;
CREATE INDEX IF NOT EXISTS track_attempts_pending_cleanup ON track_attempts(next_cleanup_at)
 WHERE writer_finished_at IS NULL OR cleaned_at IS NULL;
CREATE INDEX IF NOT EXISTS audio_presentation_attempts_pending_cleanup ON audio_presentation_attempts(next_cleanup_at)
 WHERE writer_finished_at IS NULL OR cleaned_at IS NULL;
CREATE INDEX IF NOT EXISTS static_attempts_pending_cleanup ON static_attempts(next_cleanup_at)
 WHERE writer_finished_at IS NULL OR cleaned_at IS NULL;
CREATE INDEX IF NOT EXISTS master_attempts_pending_cleanup ON master_attempts(next_cleanup_at)
 WHERE writer_finished_at IS NULL OR cleaned_at IS NULL;
CREATE INDEX IF NOT EXISTS image_attempts_pending_cleanup ON image_attempts(next_cleanup_at)
 WHERE writer_finished_at IS NULL OR cleaned_at IS NULL;

-- Keep exact native-primary upload keys after deletion for late multipart writers.
ALTER TABLE uploads ADD COLUMN IF NOT EXISTS next_cleanup_at timestamptz NOT NULL DEFAULT '-infinity';
ALTER TABLE uploads ADD COLUMN IF NOT EXISTS cleanup_s3_id text;
CREATE INDEX IF NOT EXISTS uploads_primary_pending_cleanup ON uploads(next_cleanup_at,id)
 WHERE track_id IS NULL AND status IN ('cancelled','expired');
-- Shared terminal sweeps also cover audio/text uploads after parent deletion.
-- Preserve the narrower index for installations still running the prior API.
CREATE INDEX IF NOT EXISTS uploads_terminal_pending_cleanup ON uploads(next_cleanup_at,id)
 WHERE status IN ('cancelled','expired');

-- Commit discovered IDs before remote aborts; empty listings cannot retire intent.
ALTER TABLE uploads ADD COLUMN IF NOT EXISTS cleanup_token uuid;
CREATE TABLE IF NOT EXISTS upload_multipart_cleanup (
 upload_id uuid NOT NULL REFERENCES uploads(id) ON DELETE CASCADE,
 s3_id text NOT NULL CHECK(length(s3_id)>0),
 first_seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 last_checked_at timestamptz,
 next_check_at timestamptz NOT NULL DEFAULT '-infinity',
 PRIMARY KEY(upload_id,s3_id)
);
CREATE INDEX IF NOT EXISTS upload_multipart_cleanup_due
 ON upload_multipart_cleanup(upload_id,next_check_at,s3_id);

-- Reserve worker file bytes before PUT; unknown writers survive owner removal.
CREATE SEQUENCE IF NOT EXISTS storage_write_order;
CREATE TABLE IF NOT EXISTS storage_write_intents (
 id uuid PRIMARY KEY,
 asset_id uuid NOT NULL,
 tenant_id uuid REFERENCES tenants(id) ON DELETE SET NULL,
 object_key text NOT NULL,
 bytes bigint NOT NULL CHECK(bytes>=0),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 writer_finished_at timestamptz,
 writer_finished_order bigint,
 cleaned_at timestamptz,
 CHECK((writer_finished_at IS NULL)=(writer_finished_order IS NULL)),
 CHECK(cleaned_at IS NULL OR (writer_finished_at IS NOT NULL AND cleaned_at>=writer_finished_at))
);
CREATE INDEX IF NOT EXISTS storage_write_intents_pending ON storage_write_intents(asset_id,object_key,id)
 WHERE cleaned_at IS NULL;
CREATE INDEX IF NOT EXISTS storage_write_intents_retention ON storage_write_intents(cleaned_at,id)
 WHERE writer_finished_at IS NOT NULL AND cleaned_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS storage_write_intents_environment ON storage_write_intents(tenant_id)
 WHERE cleaned_at IS NULL;

-- Derived asset file admission: exact-key high-water exposure, not disk usage.
ALTER TABLE environment_quotas ADD COLUMN IF NOT EXISTS max_derived_bytes bigint
 CHECK(max_derived_bytes BETWEEN 0 AND 9007199254740991);
CREATE TABLE IF NOT EXISTS asset_storage_state (
 asset_id uuid PRIMARY KEY,
 tenant_id uuid REFERENCES tenants(id) ON DELETE SET NULL,
 revision bigint NOT NULL DEFAULT 0,
 baseline_at timestamptz
);
-- Existing objects are unknown until a complete managed inventory is accepted.
WITH initialized AS (
 INSERT INTO asset_storage_state(asset_id,tenant_id) SELECT id,tenant_id FROM assets
 ON CONFLICT DO NOTHING RETURNING asset_id
)
UPDATE video_storage_usage v SET next_scan_at=LEAST(v.next_scan_at,now())
 FROM initialized s,assets a WHERE v.asset_id=s.asset_id AND a.id=s.asset_id
 AND a.status IN ('ready','errored') AND v.processing_token IS NULL;
CREATE INDEX IF NOT EXISTS asset_storage_state_environment ON asset_storage_state(tenant_id,asset_id);
CREATE OR REPLACE FUNCTION initialize_asset_storage_state() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 INSERT INTO asset_storage_state(asset_id,tenant_id,baseline_at) VALUES(NEW.id,NEW.tenant_id,clock_timestamp()) ON CONFLICT DO NOTHING;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS assets_initialize_storage_state ON assets;
CREATE TRIGGER assets_initialize_storage_state AFTER INSERT ON assets FOR EACH ROW EXECUTE FUNCTION initialize_asset_storage_state();
CREATE TABLE IF NOT EXISTS storage_object_baselines (
 asset_id uuid NOT NULL,
 tenant_id uuid REFERENCES tenants(id) ON DELETE SET NULL,
 object_key text NOT NULL,
 bytes bigint NOT NULL CHECK(bytes>=0),
 observed_order bigint NOT NULL,
 PRIMARY KEY(asset_id,object_key)
);
CREATE INDEX IF NOT EXISTS storage_object_baselines_environment ON storage_object_baselines(tenant_id,object_key);
CREATE INDEX IF NOT EXISTS storage_write_intents_key_usage ON storage_write_intents(tenant_id,object_key,bytes) WHERE cleaned_at IS NULL;
CREATE OR REPLACE FUNCTION is_primary_asset_file(key text) RETURNS boolean LANGUAGE sql IMMUTABLE STRICT AS $$
 SELECT key ~ '^assets/[^/]+/(source$|ingress/|sources/[0-9]+/[^/]+/source$|outputs/[0-9]+/[^/]+/(overlay-source|test-source)[.]mp4$)'
$$;
CREATE OR REPLACE FUNCTION environment_derived_byte_usage(env uuid) RETURNS numeric LANGUAGE sql STABLE AS $$
 SELECT COALESCE(sum(bytes),0) FROM (
  SELECT object_key,max(bytes) bytes FROM (
   SELECT object_key,bytes FROM storage_object_baselines WHERE tenant_id=env
   UNION ALL
   SELECT object_key,bytes FROM storage_write_intents WHERE tenant_id=env AND cleaned_at IS NULL
  ) objects WHERE NOT is_primary_asset_file(object_key) GROUP BY object_key
 ) charged
$$;
CREATE OR REPLACE FUNCTION environment_derived_baseline_missing(env uuid) RETURNS bigint LANGUAGE sql STABLE AS $$
 SELECT count(*) FROM assets a LEFT JOIN asset_storage_state s ON s.asset_id=a.id
 WHERE a.tenant_id=env AND a.status<>'deleted' AND s.baseline_at IS NULL
$$;
CREATE OR REPLACE FUNCTION guard_derived_quota_activation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.max_derived_bytes IS NOT NULL AND environment_derived_baseline_missing(NEW.tenant_id)>0 THEN
  RAISE EXCEPTION USING ERRCODE='P7505',MESSAGE='Derived storage inventory is incomplete. Wait for a complete inventory before setting this limit.';
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS environment_derived_activation ON environment_quotas;
CREATE TRIGGER environment_derived_activation BEFORE UPDATE OF max_derived_bytes ON environment_quotas FOR EACH ROW EXECUTE FUNCTION guard_derived_quota_activation();
CREATE OR REPLACE FUNCTION guard_derived_file_budget() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE maximum bigint; previous bigint; used numeric;
BEGIN
 IF NEW.tenant_id IS NULL OR NEW.cleaned_at IS NOT NULL OR is_primary_asset_file(NEW.object_key) THEN RETURN NEW; END IF;
 SELECT max_derived_bytes INTO STRICT maximum FROM environment_quotas WHERE tenant_id=NEW.tenant_id FOR UPDATE;
 IF maximum IS NULL THEN RETURN NEW; END IF;
 SELECT COALESCE(max(bytes),0) INTO previous FROM (
  SELECT bytes FROM storage_object_baselines WHERE tenant_id=NEW.tenant_id AND object_key=NEW.object_key
  UNION ALL
  SELECT bytes FROM storage_write_intents WHERE tenant_id=NEW.tenant_id AND object_key=NEW.object_key AND cleaned_at IS NULL
 ) objects;
 IF NEW.bytes<=previous THEN RETURN NEW; END IF;
 IF environment_derived_baseline_missing(NEW.tenant_id)>0 THEN
  RAISE EXCEPTION USING ERRCODE='P7505',MESSAGE='Derived storage inventory is incomplete. Wait for a complete inventory before setting this limit.';
 END IF;
 SELECT environment_derived_byte_usage(NEW.tenant_id) INTO used;
 IF used+NEW.bytes-previous>maximum THEN
  RAISE EXCEPTION USING ERRCODE='P7504',MESSAGE='Environment derived file limit reached. Remove derived files or ask an administrator to raise the limit.';
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS storage_write_intents_admission ON storage_write_intents;
CREATE TRIGGER storage_write_intents_admission BEFORE INSERT OR UPDATE OF bytes,object_key,tenant_id ON storage_write_intents FOR EACH ROW EXECUTE FUNCTION guard_derived_file_budget();
CREATE OR REPLACE FUNCTION advance_asset_storage_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 UPDATE asset_storage_state SET revision=revision+1 WHERE asset_id=NEW.asset_id;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS storage_write_intents_revision ON storage_write_intents;
CREATE TRIGGER storage_write_intents_revision AFTER INSERT OR UPDATE OF writer_finished_at,cleaned_at ON storage_write_intents FOR EACH ROW EXECUTE FUNCTION advance_asset_storage_revision();
-- Native auxiliary sessions reserve before any multipart capability is created.
-- Their writer completion is intentionally unknown, including historical rows.
ALTER TABLE uploads ADD COLUMN IF NOT EXISTS derived_reservation_recorded boolean NOT NULL DEFAULT false;
INSERT INTO storage_write_intents(id,asset_id,tenant_id,object_key,bytes)
 SELECT u.id,u.asset_id,u.tenant_id,u.object_key,u.size_bytes FROM uploads u
 WHERE u.track_id IS NOT NULL AND NOT u.derived_reservation_recorded
 AND NOT EXISTS(SELECT 1 FROM storage_write_intents w WHERE w.id=u.id)
 ON CONFLICT(id) DO NOTHING;
UPDATE uploads u SET derived_reservation_recorded=true
 WHERE u.track_id IS NOT NULL AND NOT u.derived_reservation_recorded
 AND EXISTS(SELECT 1 FROM storage_write_intents w WHERE w.id=u.id);
CREATE OR REPLACE FUNCTION reserve_native_auxiliary_file() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.track_id IS NOT NULL THEN
  INSERT INTO storage_write_intents(id,asset_id,tenant_id,object_key,bytes)
   VALUES(NEW.id,NEW.asset_id,NEW.tenant_id,NEW.object_key,NEW.size_bytes);
  NEW.derived_reservation_recorded:=true;
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS uploads_derived_reservation ON uploads;
CREATE TRIGGER uploads_derived_reservation BEFORE INSERT ON uploads FOR EACH ROW EXECUTE FUNCTION reserve_native_auxiliary_file();

-- Installation operator access is independent from tenant sessions/API keys.
CREATE TABLE IF NOT EXISTS operator_credentials (
 id uuid PRIMARY KEY, installation_id uuid NOT NULL, label text NOT NULL,
 token_hash text NOT NULL UNIQUE, scopes text[] NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), revoked_at timestamptz
);
CREATE TABLE IF NOT EXISTS operator_provisions (
 installation_id uuid NOT NULL, request_id uuid NOT NULL, payload_hash text NOT NULL,
 result jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(installation_id,request_id)
);
CREATE TABLE IF NOT EXISTS operator_allocations (
 tenant_id uuid PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
 revision bigint NOT NULL CHECK(revision BETWEEN 1 AND 9007199254740991),
 limits jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS operator_audit (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, credential_id uuid NOT NULL,
 target_id uuid NOT NULL, action text NOT NULL, revision bigint,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS operator_audit_retention ON operator_audit(created_at,id);

ALTER TABLE operator_audit ADD COLUMN IF NOT EXISTS outcome text NOT NULL DEFAULT 'applied' CHECK(outcome IN ('applied','failed'));
