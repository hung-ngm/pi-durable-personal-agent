create table "telegram_links" (
	"telegram_user_id" text not null primary key,
	"user_id" text not null unique references "user" ("id") on delete cascade,
	"chat_id" text not null,
	"linked_at" integer not null
);

create table "telegram_link_codes" (
	"code_hash" text not null primary key,
	"user_id" text not null references "user" ("id") on delete cascade,
	"expires_at" integer not null
);

create index "telegram_link_codes_user_id_idx" on "telegram_link_codes" ("user_id");
