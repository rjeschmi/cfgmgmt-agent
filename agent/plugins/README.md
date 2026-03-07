# cfgmgmt-agent plugins

Plugins extend the agent with new resource kinds without recompiling.

## How it works

At reconcile time, if the agent encounters a `kind` it doesn't recognise
built-in, it looks for an executable at:

```
/etc/cfgmgmt-agent/plugins/<kind>
```

If found, it runs it with the resource spec JSON written to **stdin** and
reads a `ResourceResult` JSON from **stdout**.

## Protocol

**Input (stdin):**
```json
{
  "name": "my-resource",
  "...": "...any spec fields from the manifest..."
}
```

**Output (stdout):**
```json
{
  "status": "compliant",
  "changes": []
}
```

| Field     | Type             | Values                                          |
|-----------|------------------|-------------------------------------------------|
| `status`  | string           | `compliant`, `applied`, `failed`, `skipped`     |
| `changes` | array of strings | human-readable description of changes made      |
| `error`   | string (optional)| error message when status is `failed`           |

Exit code non-zero → the agent records status `failed` using stderr as the
error message, ignoring stdout.

## Deploying plugins

Drop the plugin executable onto each node. Using the `cfgmgmt-agent` model's
`deploy` method or a `file` + `exec` resource in the manifest is the
recommended way:

```json
{
  "kind": "file",
  "name": "plugin-nginx",
  "spec": {
    "path": "/etc/cfgmgmt-agent/plugins/nginx",
    "ensure": "present",
    "content": "#!/bin/bash\n...",
    "mode": "0755"
  }
}
```

## Example

See `nginx` in this directory for a worked example.
