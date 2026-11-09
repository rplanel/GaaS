-- Custom SQL migration file, put your code below! --
-- #237 / R7: acquire_sync_lock returns the lock's `locked_at`, stamped by the
-- database's clock, so the sync request clear can bound itself by a timestamp
-- from the same clock that wrote `sync_requested_at` (R7: no app-server skew).
-- The return type changes, so the function is dropped and re-created; a
-- CREATE OR REPLACE cannot change it. The re-created function needs its own
-- REVOKE from PUBLIC: the default privileges of 20260206135237 grant
-- `service_role` execute but leave PUBLIC the hardwired one, and the
-- schema-wide revoke of 20261019120528 covers only the routines that existed
-- then.
DROP FUNCTION "galaxy"."acquire_sync_lock"(integer, integer);--> statement-breakpoint
CREATE FUNCTION "galaxy"."acquire_sync_lock"(
  p_analysis_id integer,
  p_ttl_seconds integer
) RETURNS timestamp with time zone
LANGUAGE plpgsql
AS $$
DECLARE
  now timestamp with time zone := now();
  expires_at timestamp with time zone := now + (p_ttl_seconds || ' seconds')::interval;
  locked_at timestamp with time zone;
BEGIN
  INSERT INTO "galaxy"."sync_locks" ("analysis_id", "locked_at", "expires_at")
  VALUES (p_analysis_id, now, expires_at)
  ON CONFLICT ("analysis_id") DO UPDATE
    SET "locked_at" = EXCLUDED."locked_at",
        "expires_at" = EXCLUDED."expires_at"
    WHERE "galaxy"."sync_locks"."expires_at" <= now
  RETURNING "galaxy"."sync_locks"."locked_at" INTO locked_at;
  RETURN locked_at;
END;
$$;--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION "galaxy"."acquire_sync_lock"(integer, integer) FROM PUBLIC;
