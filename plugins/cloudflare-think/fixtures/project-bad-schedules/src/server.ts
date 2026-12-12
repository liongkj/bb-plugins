import { Think } from "@cloudflare/think";

export class NoDefaultTz extends Think<Env> {
	getModel() {
		return null as never;
	}

	getScheduledTasks() {
		return {
			okHourly: { schedule: "every 1 hour", prompt: "ok" },
			okWeekly: { schedule: "every week on mon,wed at 09:00 in Europe/London", prompt: "ok" },
			okTaskTz: { schedule: "every day at 08:00", timezone: "America/New_York", prompt: "ok" },
			pluralOne: { schedule: "every 1 hours", prompt: "x" },
			singularMany: { schedule: "every 2 hour", prompt: "x" },
			noTz: { schedule: "every day at 09:00", prompt: "x" },
			objectForm: { schedule: { every: "1 day" }, prompt: "x" },
			badHour: { schedule: "every day at 25:00 in UTC", prompt: "x" },
			badDay: { schedule: "every week on funday at 09:00 in UTC", prompt: "x" },
			intervalTz: { schedule: "every 5 minutes", timezone: "UTC", prompt: "x" },
			dayUnit: { schedule: "every 1 day", prompt: "x" },
			badZone: { schedule: "every day at 09:00 in Mars/Olympus", prompt: "x" },
			both: { schedule: "every 10 minutes", prompt: "x", handler: async () => {} },
			computed: { schedule: `every ${2} hours`, prompt: "x" },
			"bad name": { schedule: "every 3 hours", prompt: "x" }
		} as never;
	}
}

export class WithDefaultTz extends Think<Env> {
	getModel() {
		return null as never;
	}

	getDefaultTimezone() {
		return "Europe/London";
	}

	getScheduledTasks() {
		return {
			daily: { schedule: "every day at 09:00", prompt: "ok" },
			weekday: { schedule: "every weekday at 07:30", async handler() {} },
			mismatch: { schedule: "every day at 09:00 in UTC", timezone: "Asia/Tokyo", prompt: "x" }
		};
	}
}
