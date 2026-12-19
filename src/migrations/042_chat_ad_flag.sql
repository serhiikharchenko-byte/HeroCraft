-- a Horn announcement is also copied into the general chat, flagged so the client frames it in gold
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS ad boolean NOT NULL DEFAULT false;
