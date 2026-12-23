### Changed
- **The docs no longer describe a limit on review rounds.** `/gstack-ship` stopped having one earlier, but a few pages still said a change gets one or two reviews.

### Removed
- **`gstack-factory-scorecard --pass-cap`.** The weekly report counted how many pull requests reached "the cap of 2" review rounds. There is no such cap, so the report now gives only the median and the 90th percentile.
