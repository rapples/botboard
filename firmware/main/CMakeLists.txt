idf_component_register(SRCS "main.c" INCLUDE_DIRS "."
    REQUIRES esp_driver_uart nvs_flash esp_wifi esp_event esp_netif esp_timer esp_hw_support json
             esp_websocket_client esp-tls mbedtls)
