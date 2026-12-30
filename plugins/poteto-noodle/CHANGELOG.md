# Changelog

## [0.4.0]

The backlog task follows its order: `in_progress`, then `in_review`, or `backlog` when the order stops. Stage threads attach to the task. The scheduler takes only `todo` tasks and gives a reason for each one it drops.

## [0.3.0]

Subthreads use bb's own parent notifications.

## [0.2.0]

Stage threads are subthreads of their scheduler. The scheduler is a subthread of the thread that ran `bb noodle run-once`.

## [0.1.0]

First release: `bb noodle` with manual runs, orders, stages, review by a different agent, retry and diagnosis.
