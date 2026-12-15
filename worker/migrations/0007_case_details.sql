-- What a case was about, for /warnings: the member's name when it was made (a mention shows only an id until Discord
-- has loaded them), and for automod's cases the message that was removed.
ALTER TABLE cases ADD COLUMN user_name TEXT;
ALTER TABLE cases ADD COLUMN message TEXT;
