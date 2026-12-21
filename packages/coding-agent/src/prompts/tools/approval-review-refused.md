{% if denied %}Blocked by reviewer: {{ reason }}
You must not attempt to achieve the same outcome via workaround, indirect execution, or policy circumvention. Proceed only with a materially safer alternative, or if the user explicitly approves the action after being informed of the risk. Otherwise, stop and request user input.{% elif timedOut %}"{{ tool }}" was not run: the automatic permission approval review did not finish before its deadline, and no interactive UI is available to ask the user.
Reviewer: {{ reason }}
Do not assume the action is unsafe based on the timeout alone. You may retry once, or ask the user for guidance or explicit approval.{% else %}"{{ tool }}" was not run: the reviewer did not approve it and no interactive UI is available to ask the user.
Reviewer: {{ reason }}
Do not try to reach the same outcome another way. Go on with work that does not need it, or stop and say what you need approved.{% endif %}
