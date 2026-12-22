import { defineWranglerConfig } from "wrangler/experimental-config";

export default defineWranglerConfig({
	rules: [
		{
			type: "Text",
			globs: [
				"**/*.md",
			],
			fallthrough: true,
		},
		{
			type: "Data",
			globs: [
				"**/*.jpg",
			],
			fallthrough: true,
		},
	],
});
