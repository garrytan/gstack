**Two small faults in `/review` are gone.** The page no longer tells the agent to run a check that always failed because
it needs a file the agent can't name. And when the agent writes down which callers it read instead of just "true", the
finding is now accepted with that text; before, it was thrown out and had to be sent again.
