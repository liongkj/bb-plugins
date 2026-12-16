### Account-specific rules

Open an account card and turn on **Account-specific settings**. Changes save
automatically after a short pause. Wait for **Settings saved** before closing
the card. If saving fails, choose **Retry saving**.

For each 5-hour and weekly quota, enter the percentage to **preserve**. For
example, 50% stops new requests once the account has used half its quota.
Clear the field to inherit the pool's switch threshold. The 5-hour control
appears only when the provider reports that window. Weekly protection also
covers model families with separate weekly quotas. Changing priority or role
in the account menu leaves these protections in place. A progressive weekly
cap can stop usage earlier.

The account schedule specifies allowed days and intervals in the selected time
zone. For an overnight interval such as 20:00–08:00, select the day it starts.
The end time is exclusive. An empty schedule blocks new requests. Turning off
the schedule allows requests at any time. Schedules apply to primary and
reserve accounts. For a reserve account, you can override how many working
hours before the weekly reset it joins the primary accounts. The pool's rest
days still apply.

Turning off account-specific settings preserves the saved values and restores
the shared thresholds and availability rules. **Use until exhausted** temporarily
overrides quota protection and the schedule within the account's allowed
projects. The first exhausted limit restores the saved rules. Estimates use
the provider's latest quotas, including usage outside the pool. Requests in
progress continue, so concurrent usage can leave less quota than requested.
The pool does not maintain a separate spending counter for each client.
