CREATE TABLE "store_office_events" (
    "delivery_id" TEXT PRIMARY KEY,
    "event" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "action" TEXT,
    "payload" JSONB NOT NULL,
    "user_id" INTEGER,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processed_at" TIMESTAMP(3)
);
CREATE INDEX "store_office_events_event_created_at_idx" ON "store_office_events"("event", "created_at");

CREATE TABLE "store_office_password_links" (
    "user_id" INTEGER PRIMARY KEY REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "token_hash" TEXT NOT NULL UNIQUE,
    "expires_at" TIMESTAMP(3) NOT NULL
);
