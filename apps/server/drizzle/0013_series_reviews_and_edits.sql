CREATE TABLE `series_reviews` (
	`profile_id` text NOT NULL,
	`series_id` text NOT NULL,
	`rating` real,
	`body` text,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`profile_id`, `series_id`),
	FOREIGN KEY (`profile_id`) REFERENCES `profiles`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`series_id`) REFERENCES `series`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `series` ADD `sort_title` text;--> statement-breakpoint
ALTER TABLE `series` ADD `locked_json` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `series` ADD `rt_slug` text;--> statement-breakpoint
ALTER TABLE `series` ADD `external_ratings_json` text;--> statement-breakpoint
ALTER TABLE `series` ADD `external_ratings_at` integer;