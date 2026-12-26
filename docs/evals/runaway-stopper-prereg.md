# Runaway stopper: does the money check earn its place?

**Status:** plan. The skill runs inside a crew, so a masked trial can't show what it does; past spending and live crews can.

- **Question.** Does the check in `runaway-stopper/check.js` stop new starts while a crew wastes money, and leave healthy
  days alone?
- **Replay.** Run the real program hour by hour over a crew's past spending and pull requests: weeks with a known runaway
  and weeks without one. For each signal record when it first fires, the dollars still to come, and the hours it fired on a
  healthy day.
- **Pass.** On every known runaway, a signal that stops fires before half of the money is gone. On weeks without one, a
  signal stops starts only in hours whose waste was real. A signal that fires on healthy work only warns.
- **Live.** For four weeks count the stops, what the Captain did next, and the stops the owner calls wrong. Two wrong stops
  in one crew turn that signal into a warning.
- **Not measured.** What a crew would have spent without the stop: the replay can't know what a warning would have changed.
