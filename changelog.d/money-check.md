### Changed
- **`/runaway-stopper` now notices when a crew wastes money, and it runs by itself.** `/captain`'s start program runs one check before every worker, and the first start creates a small "Hourly money check" thread that repeats it once an hour while workers run. There is nothing to set up.
- Three kinds of waste stop new workers, each only when a quarter of your daily limit went out in six hours: finished changes pile up, long conversations are stored again on every wake, or changes are tested again and again without landing. The Captain gets one message with the dollars, the threads and the way out. If it's still so an hour later, no new worker starts until it's better, and you hear it once, in plain words. Your own systems, a stuck release and data at risk can still start, with a reason.
- You also hear, once a day, when the daily limit is used up while workers still run. While all is well the check says nothing.
- The check never cuts off running work, and it has no limit on tokens, a thread's age or review rounds. To switch the hourly check off, see the last lines of `/runaway-stopper`.

### Removed
- `gstack-runaway` and its handoff templates. They flagged threads by tokens and age, which says how much a thread worked and not whether the work was wasted.
