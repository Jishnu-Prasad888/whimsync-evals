# **Order Handling** 

Every order follows the same path. 

> **[Figure (diagram)]**: A process flowchart illustrating the linear workflow for order fulfillment.

```mermaid
flowchart LR
A["Receive order"] --> B["Check stock"]
B --> C["Pack items"]
C --> D["Ship parcel"]
```

Exceptions go to the shift lead.