# **Order Handling** 

Every order follows the same path. 

> **[Figure (diagram)]**: A flow diagram illustrating the standard order fulfillment process from receiving an order to shipping the parcel.

```mermaid
flowchart LR
A["Receive order"] --> B["Check stock"]
B --> C["Pack items"]
C --> D["Ship parcel"]
```

Exceptions go to the shift lead.