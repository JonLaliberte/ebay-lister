CREATE TABLE `ebay_imports` (
	`listing_id` varchar(32) NOT NULL,
	`sku` varchar(50) NOT NULL,
	`original_sku` varchar(50) NOT NULL,
	`item_id` varchar(36) NOT NULL,
	`snapshot` longtext NOT NULL,
	`copied` int NOT NULL DEFAULT 0,
	`step` varchar(16) NOT NULL,
	`offer_id` varchar(32),
	CONSTRAINT `ebay_imports_listing_id` PRIMARY KEY(`listing_id`),
	CONSTRAINT `ebay_imports_sku_unique` UNIQUE(`sku`)
);
