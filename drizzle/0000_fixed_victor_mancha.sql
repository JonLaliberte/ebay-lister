CREATE TABLE `deleted_items` (
	`id` varchar(36) NOT NULL,
	`deleted_at` datetime(3) NOT NULL,
	CONSTRAINT `deleted_items_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `ebay_connection` (
	`id` int NOT NULL,
	`sealed` text NOT NULL,
	`updated_at` datetime(3) NOT NULL,
	CONSTRAINT `ebay_connection_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `items` (
	`id` varchar(36) NOT NULL,
	`upload_id` varchar(36),
	`sku` varchar(50) NOT NULL,
	`name` varchar(255) NOT NULL,
	`location_note` varchar(255) NOT NULL DEFAULT '',
	`stage` varchar(16) NOT NULL,
	`revision` int NOT NULL DEFAULT 0,
	`last_save_id` varchar(64),
	`listing` longtext,
	`preparation` longtext,
	`preparation_error` text,
	`comps` longtext,
	`comps_status` varchar(16),
	`shipping` longtext,
	`cross_list` longtext,
	`usage` longtext,
	`ebay_listing_id` varchar(32),
	`ebay_offer_id` varchar(32),
	`image_urls` longtext,
	`uploaded_photo_ids` longtext,
	`publication_attempt_sku` varchar(50),
	`post_warnings` longtext,
	`error` text,
	`posted_at` datetime(3),
	`created_at` datetime(3) NOT NULL,
	`updated_at` datetime(3) NOT NULL,
	CONSTRAINT `items_id` PRIMARY KEY(`id`),
	CONSTRAINT `items_sku_unique` UNIQUE(`sku`)
);
--> statement-breakpoint
CREATE TABLE `jobs` (
	`id` varchar(36) NOT NULL,
	`kind` varchar(16) NOT NULL,
	`subject_id` varchar(36) NOT NULL,
	`subject_revision` int NOT NULL DEFAULT 0,
	`state` varchar(16) NOT NULL,
	`attempts` int NOT NULL DEFAULT 0,
	`transient_retries` int NOT NULL DEFAULT 0,
	`run_after` datetime(3) NOT NULL,
	`claimed_until` datetime(3),
	`last_error` text,
	`created_at` datetime(3) NOT NULL,
	`updated_at` datetime(3) NOT NULL,
	CONSTRAINT `jobs_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `photos` (
	`id` varchar(36) NOT NULL,
	`upload_id` varchar(36) NOT NULL,
	`item_id` varchar(36),
	`position` int NOT NULL DEFAULT 0,
	`media_type` varchar(64) NOT NULL,
	`analysis_selected` boolean NOT NULL DEFAULT true,
	`processed_at` datetime(3),
	`error` text,
	`removed_at` datetime(3),
	`created_at` datetime(3) NOT NULL,
	`updated_at` datetime(3) NOT NULL,
	CONSTRAINT `photos_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `settings` (
	`key` varchar(64) NOT NULL,
	`value` longtext NOT NULL,
	`updated_at` datetime(3) NOT NULL,
	CONSTRAINT `settings_key` PRIMARY KEY(`key`)
);
--> statement-breakpoint
CREATE TABLE `uploads` (
	`id` varchar(36) NOT NULL,
	`state` varchar(16) NOT NULL,
	`photo_count` int NOT NULL DEFAULT 0,
	`error` text,
	`created_at` datetime(3) NOT NULL,
	`completed_at` datetime(3),
	`updated_at` datetime(3) NOT NULL,
	CONSTRAINT `uploads_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE INDEX `deleted_items_at_idx` ON `deleted_items` (`deleted_at`);--> statement-breakpoint
CREATE INDEX `items_updated_idx` ON `items` (`updated_at`);--> statement-breakpoint
CREATE INDEX `items_stage_idx` ON `items` (`stage`);--> statement-breakpoint
CREATE INDEX `jobs_ready_idx` ON `jobs` (`state`,`kind`,`run_after`);--> statement-breakpoint
CREATE INDEX `jobs_subject_idx` ON `jobs` (`subject_id`);--> statement-breakpoint
CREATE INDEX `photos_item_idx` ON `photos` (`item_id`);--> statement-breakpoint
CREATE INDEX `photos_upload_idx` ON `photos` (`upload_id`);--> statement-breakpoint
CREATE INDEX `photos_updated_idx` ON `photos` (`updated_at`);--> statement-breakpoint
CREATE INDEX `uploads_updated_idx` ON `uploads` (`updated_at`);